// src/investments/investments.service.ts
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from 'src/common/prisma/prisma.service';
import * as XLSX from 'xlsx';
import { CurrencyService } from '../currency/currency.service';
import { sumInBaseCurrency } from './investment-currency-totals';
import { CreateInvestmentAssetDto } from './dto/create-investment-asset.dto';
import { UpdateInvestmentAssetDto } from './dto/update-investment-asset.dto';
import { CreateInvestmentValuationDto } from './dto/create-valuation.dto';
import { CreateInvestmentValuationsBatchDto } from './dto/create-valuations-batch.dto';
import { UpdateInvestmentValuationDto } from './dto/update-valuation.dto';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  addUtcDays as addPerformanceUtcDays,
  buildPortfolioPerformanceSeries,
  calculateAssetPeriodReturns,
  calculatePeriodPerformance,
  externalFlowForOperation,
  startOfUtcDay as startOfPerformanceUtcDay,
} from './investment-performance';
type Tx = Prisma.TransactionClient;

/**
 * IMPORTANT (schema alignment)
 * --------------------------------
 * This service assumes InvestmentOperation.type can store:
 *  - transfer_in, transfer_out, buy, sell, swap_in, swap_out
 *
 * Update your Prisma enum InvestmentOperationType accordingly, and remove any legacy values:
 *   enum InvestmentOperationType {
 *     transfer_in
 *     transfer_out
 *     buy
 *     sell
 *     swap_in
 *     swap_out
 *   }
 *
 * If you keep a different enum, you must map values consistently (do NOT rely on `as any` long-term).
 */

// Origen por defecto de una valoración: la crea una persona desde la app. Los crons del servidor
// (EODHD, Kraken) y las importaciones indican el suyo explícitamente.
export const MANUAL_SOURCE = 'Manual';

@Injectable()
export class InvestmentsService {
  constructor(private prisma: PrismaService, private currency: CurrencyService) {}

  // =============================
  // Helpers (validation & parsing)
  // =============================
  private requireInt(x: any, label: string) {
    const n = Number(x);
    if (!Number.isInteger(n)) throw new BadRequestException(`Invalid ${label}`);
    return n;
  }

  private parseAmount(x: any, label: string) {
    const n = Number(x);
    if (!Number.isFinite(n) || n <= 0) throw new BadRequestException(`Invalid ${label}`);
    return n;
  }

  private parseNonNegative(x: any, label: string) {
    const n = Number(x);
    if (!Number.isFinite(n) || n < 0) throw new BadRequestException(`Invalid ${label}`);
    return n;
  }

  private parseFee(x: any) {
    return this.parseNonNegative(x ?? 0, 'fee');
  }

private parseQuantity(x: any) {
  if (x === undefined || x === null || x === "") return null; // opcional
  const n = Number(x);
  if (!Number.isFinite(n) || n <= 0) throw new BadRequestException("Invalid quantity");
  return new Prisma.Decimal(n);
}

private async adjustAssetQuantityTx(
  tx: Tx,
  userId: number,
  assetId: number,
  delta: Prisma.Decimal, // puede ser + o -
) {
  // Si delta es negativo, protege contra quedar en negativo
  const isNeg = delta.isNegative?.() ? delta.isNegative() : delta.lessThan(0);

  if (isNeg) {
    const updated = await tx.investmentAsset.updateMany({
      where: {
        id: assetId,
        userId,
        active: true,
        // quantity >= abs(delta)
        quantity: { gte: delta.abs() },
      },
      data: { quantity: { decrement: delta.abs() } },
    });

    if (updated.count !== 1) {
      throw new BadRequestException("No tienes tantas participaciones en esta inversión.");
    }
    return;
  }

  // delta positivo => incrementa
  await tx.investmentAsset.updateMany({
    where: { id: assetId, userId, active: true },
    data: { quantity: { increment: delta } },
  });
}


  private parseDate(x: any) {
    const d = x ? new Date(x) : new Date();
    if (Number.isNaN(d.getTime())) throw new BadRequestException('Invalid date');
    return d;
  }

  // Normalize "date-only" in UTC (00:00:00Z) to avoid duplicated snapshots by time component
  private startOfUtcDay(d: Date) {
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  }

  private normalizeCurrency(x: any, fallback = 'EUR') {
    const c = (x ?? fallback).toString().trim().toUpperCase();
    return c || fallback;
  }

  public async assertAssetOwned(userId: number, assetId: number) {
    if (!Number.isInteger(assetId)) throw new BadRequestException('Invalid assetId');

    const asset = await this.prisma.investmentAsset.findFirst({
      where: { id: assetId, userId, active: true },
      select: { id: true },
    });

    if (!asset) throw new NotFoundException('Investment asset not found');
    return true;
  }

  private async assertWalletKind(
    userId: number,
    walletId: number,
    kind: 'cash' | 'investment',
  ) {
    if (!Number.isInteger(walletId)) throw new BadRequestException('Invalid walletId');

    const w = await this.prisma.wallet.findFirst({
      where: { id: walletId, userId, active: true },
      select: { id: true, kind: true, balance: true },
    });

    if (!w) throw new NotFoundException('Wallet not found');

    if (String(w.kind) !== kind) {
      throw new BadRequestException(`Wallet ${walletId} must be a ${kind} wallet`);
    }

    return w;
  }

  /**
   * HARD RULE: exactly 1 investment wallet.
   */
  private async getSingleInvestmentWallet(userId: number) {
    const wallets = await this.prisma.wallet.findMany({
      where: { userId, active: true, kind: 'investment' as any },
      select: { id: true },
      orderBy: { position: 'asc' },
      take: 2,
    });

    if (wallets.length === 0) throw new BadRequestException('No investment wallet found');
    if (wallets.length > 1) {
      throw new BadRequestException(
        'Multiple investment wallets found. This version supports exactly 1 investment wallet.',
      );
    }
    return wallets[0].id;
  }

  /**
   * Atomic cash decrement to avoid race conditions:
   * update balance only if balance >= amount.
   */
  private async atomicDecrementCashWallet(
    tx: any,
    userId: number,
    cashWalletId: number,
    amount: number,
  ) {
    if (!Number.isFinite(amount) || amount <= 0) throw new BadRequestException('Invalid amount');

    const updated = await tx.wallet.updateMany({
      where: {
        id: cashWalletId,
        userId,
        active: true,
        kind: 'cash' as any,
        balance: { gte: amount },
      },
      data: { balance: { decrement: amount } },
    });

    if (updated.count !== 1) {
      throw new BadRequestException('Insufficient funds');
    }
  }

  // =============================
  // Portfolio Value (for snapshots)
  // =============================

  private async getPortfolioPerformanceData(userId: number, asOf: Date) {
    const assets = await this.prisma.investmentAsset.findMany({
      where: { userId, active: true, archived: false },
      select: { id: true, createdAt: true, initialInvested: true, initialIsExternal: true, currency: true },
    });
    const assetIds = assets.map((asset) => asset.id);

    if (!assetIds.length) {
      return {
        ...buildPortfolioPerformanceSeries({ assets: [], operations: [], valuations: [], asOf }),
        inputs: { assets: [], operations: [], valuations: [] },
      };
    }

    const [operations, valuations] = await Promise.all([
      this.prisma.investmentOperation.findMany({
        where: { userId, active: true, assetId: { in: assetIds }, date: { lte: asOf } },
        select: { id: true, assetId: true, type: true, date: true, amount: true, fee: true, isExternal: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.investmentValuationSnapshot.findMany({
        where: { userId, active: true, assetId: { in: assetIds }, date: { lte: asOf } },
        select: { id: true, assetId: true, date: true, value: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const normalizedAssets = assets.map((asset) => ({
        id: asset.id,
        createdAt: asset.createdAt,
        initialInvested: Number(asset.initialInvested || 0),
        initialIsExternal: asset.initialIsExternal,
      }));
    const normalizedOperations = operations.map((operation) => ({
        ...operation,
        type: String(operation.type),
        amount: Number(operation.amount || 0),
        fee: Number(operation.fee || 0),
      }));
    const normalizedValuations = valuations.map((valuation) => ({
        ...valuation,
        value: Number(valuation.value || 0),
      }));
    const native = buildPortfolioPerformanceSeries({
      assets: normalizedAssets,
      operations: normalizedOperations,
      valuations: normalizedValuations,
      asOf,
    });

    // Activos en otra moneda: la serie de la cartera (equity, aportaciones, resultado) se calcula con
    // todo convertido a la moneda base con el tipo ACTUAL. assetValues y inputs siguen en la moneda
    // de cada activo (las rentabilidades por activo se muestran en su propia moneda).
    const baseCurrency = (await this.prisma.user.findUnique({ where: { id: userId }, select: { currency: true } }))?.currency ?? 'EUR';
    const rates = new Map<number, number>();
    for (const asset of assets) {
      const cur = String(asset.currency || baseCurrency).toUpperCase();
      if (cur === baseCurrency) continue;
      try {
        rates.set(asset.id, (await this.currency.getCurrentRate(cur, baseCurrency)).toNumber());
      } catch {
        /* sin tipo de cambio: ese activo se suma sin convertir */
      }
    }
    const rateOf = (assetId: number) => rates.get(assetId) ?? 1;
    const points = rates.size
      ? buildPortfolioPerformanceSeries({
          assets: normalizedAssets.map((a) => ({ ...a, initialInvested: a.initialInvested * rateOf(a.id) })),
          operations: normalizedOperations.map((o) => ({ ...o, amount: o.amount * rateOf(o.assetId), fee: o.fee * rateOf(o.assetId) })),
          valuations: normalizedValuations.map((v) => ({ ...v, value: v.value * rateOf(v.assetId) })),
          asOf,
        }).points
      : native.points;

    return {
      ...native,
      points,
      // Entradas ya normalizadas: getSummary las reutiliza para las rentabilidades por activo.
      inputs: { assets: normalizedAssets, operations: normalizedOperations, valuations: normalizedValuations },
    };
  }

  /**
   * Portfolio mark-to-model at a target date:
   * - For each asset: last valuation <= target (if exists), else fallback to "book value"
   * - Book value is computed from initialInvested + cash in/out + swaps in/out
   *   (swaps are included here to keep per-asset allocation coherent when user swaps)
   */
  private async getPortfolioValueAt(userId: number, target: Date): Promise<number> {
    const { points } = await this.getPortfolioPerformanceData(userId, target);
    return points.at(-1)?.equity ?? 0;
  }

  // =============================
  // Investment wallet balance recalculation
  // =============================

  /**
   * Recalculates investment wallet balance = sum(last valuation per asset), fallback to "book value".
   * Book value includes swaps to preserve allocation after swaps.
   */
  public async recalcInvestmentWalletBalance(userId: number) {
    const investmentWalletId = await this.getSingleInvestmentWallet(userId);
    const totalCurrentValue = await this.getPortfolioValueAt(userId, new Date());

    await this.prisma.wallet.update({
      where: { id: investmentWalletId },
      data: { balance: totalCurrentValue },
    });
  }

  // =============================
  // Assets (CRUD)
  // =============================
  async createAsset(userId: number, dto: CreateInvestmentAssetDto) {
    const name = (dto.name ?? '').trim();
    if (!name) throw new BadRequestException('Name is required');

    const currency = this.normalizeCurrency(dto.currency, 'EUR');
    const initialInvested = this.parseNonNegative(dto.initialInvested ?? 0, 'initialInvested');

    await this.assertAssetNameFree(userId, name);

    const create = () =>
      this.prisma.investmentAsset.create({
        data: {
          userId,
          name,
          abbreviation: dto.abbreviation?.trim() || null,
          identificator: dto.identificator?.trim()?.toUpperCase() || null,
          quantity: this.parseNonNegative(dto.quantity ?? 0, 'quantity'),
          description: dto.description?.trim() || null,
          type: dto.type ?? 'custom',
          riskType: (dto as any).riskType,
          currency,
          provider: dto.provider?.trim() || null,
          metadataUrl: dto.metadataUrl?.trim() || null,
          initialInvested,
          initialIsExternal: dto.initialIsExternal === true,
          active: true,
        },
      });

    return this.withNameConflictRetry(userId, name, undefined, create);
  }

  // =============================
  // Nombre único de activo
  // =============================
  // Regla: un usuario no puede tener dos inversiones ACTIVAS con el mismo nombre (las eliminadas, active: false, no
  // cuentan). Un archivado sigue siendo activo, así que sí bloquea el nombre.

  /** Falla con un 409 claro si ya existe otra inversión activa (o archivada) con ese nombre. */
  private async assertAssetNameFree(userId: number, name: string, exceptId?: number) {
    const dup = await this.prisma.investmentAsset.findFirst({
      where: { userId, name, active: true, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true, archived: true },
    });
    if (!dup) return;
    throw new ConflictException(
      dup.archived
        ? `Ya tienes una inversión archivada llamada "${name}". Restáurala desde "Archivadas" o usa otro nombre.`
        : `Ya tienes una inversión llamada "${name}".`,
    );
  }

  /**
   * Ejecuta `write` y, si choca con la restricción única (P2002), lo resuelve:
   *  - mientras el índice de la base de datos siga siendo único también para eliminadas (antes de aplicar la
   *    migración `investment_asset_name_unique_active`), una inversión ELIMINADA con ese nombre lo bloquea: se libera
   *    renombrándola y se reintenta una vez;
   *  - si el bloqueo es una activa (dos peticiones a la vez), responde 409 con el motivo real, no un 500.
   */
  private async withNameConflictRetry<T>(userId: number, name: string, exceptId: number | undefined, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } catch (e: any) {
      if (e?.code !== 'P2002') throw e;
      const blocker = await this.prisma.investmentAsset.findFirst({
        where: { userId, name, ...(exceptId ? { id: { not: exceptId } } : {}) },
        select: { id: true, active: true },
      });
      if (blocker && !blocker.active) {
        await this.prisma.investmentAsset.update({ where: { id: blocker.id }, data: { name: `${name} (eliminada #${blocker.id})` } });
        try {
          return await write();
        } catch (e2: any) {
          if (e2?.code !== 'P2002') throw e2;
        }
      }
      throw new ConflictException(`Ya tienes una inversión llamada "${name}".`);
    }
  }

  async listAssets(userId: number) {
    return this.prisma.investmentAsset.findMany({
      where: { userId, active: true, archived: false },
      orderBy: { name: 'asc' },
    });
  }

  async listArchivedAssets(userId: number) {
    return this.prisma.investmentAsset.findMany({
      where: { userId, active: true, archived: true },
      orderBy: { name: 'asc' },
    });
  }

  async getAsset(userId: number, id: number) {
    if (!Number.isInteger(id)) throw new BadRequestException('Invalid assetId');

    const asset = await this.prisma.investmentAsset.findFirst({
      where: { id, userId, active: true },
    });
    if (!asset) throw new NotFoundException('Investment asset not found');
    return asset;
  }

  async updateAsset(userId: number, id: number, dto: UpdateInvestmentAssetDto) {
    await this.getAsset(userId, id);

    const data: any = {};

    if (dto.name !== undefined) {
      const n = String(dto.name).trim();
      if (!n) throw new BadRequestException('Name cannot be empty');
      await this.assertAssetNameFree(userId, n, id);
      data.name = n;
    }

    if (dto.type !== undefined) data.type = dto.type;
    if ((dto as any).riskType !== undefined) data.riskType = (dto as any).riskType;

    if (dto.currency !== undefined) {
      const c = String(dto.currency).trim().toUpperCase();
      if (!c) throw new BadRequestException('Currency cannot be empty');
      data.currency = c;
    }

    if (dto.initialInvested !== undefined) {
      data.initialInvested = this.parseNonNegative(dto.initialInvested, 'initialInvested');
    }

    if (dto.initialIsExternal !== undefined && dto.initialIsExternal !== null) data.initialIsExternal = dto.initialIsExternal === true;

    if ('provider' in (dto as any)) {
      const raw = (dto as any).provider;
      data.provider = raw && String(raw).trim() ? String(raw).trim() : null;
    }

    if ('metadataUrl' in (dto as any)) {
      const raw = (dto as any).metadataUrl;
      data.metadataUrl = raw && String(raw).trim() ? String(raw).trim() : null;
    }

    if ('identificator' in (dto as any)) {
      const raw = (dto as any).identificator;
      data.identificator = raw && String(raw).trim() ? String(raw).trim().toUpperCase() : null;
    }

    if ('abbreviation' in (dto as any)) {
      const raw = (dto as any).abbreviation;
      data.abbreviation = raw && String(raw).trim() ? String(raw).trim() : null;
    }

    if (dto.quantity !== undefined) {
      data.quantity = this.parseNonNegative(dto.quantity, 'quantity');
    }

    if ('description' in (dto as any)) {
      const raw = (dto as any).description;
      data.description = raw && String(raw).trim() ? String(raw).trim() : null;
    }

    const update = () => this.prisma.investmentAsset.update({ where: { id }, data });
    const updated = data.name ? await this.withNameConflictRetry(userId, data.name, id, update) : await update();

    await this.recalcInvestmentWalletBalance(userId);
    return updated;
  }

  async deleteAsset(userId: number, id: number) {
    await this.getAsset(userId, id);

    const deleted = await this.prisma.investmentAsset.update({
      where: { id },
      data: { active: false },
    });

    await this.recalcInvestmentWalletBalance(userId);
    return deleted;
  }

  async unarchiveAsset(userId: number, id: number) {
    const asset = await this.prisma.investmentAsset.findFirst({
      where: { id, userId, active: true, archived: true },
    });
    if (!asset) throw new NotFoundException('Investment asset not found');

    const result = await this.prisma.investmentAsset.update({
      where: { id },
      data: { archived: false },
    });

    await this.recalcInvestmentWalletBalance(userId);
    return result;
  }

  async archiveAsset(userId: number, id: number) {
    await this.getAsset(userId, id);

    const lastValuation = await this.prisma.investmentValuationSnapshot.findFirst({
      where: { assetId: id, userId, active: true },
      orderBy: { date: 'desc' },
      select: { value: true },
    });

    if (!lastValuation || Number(lastValuation.value) !== 0) {
      throw new BadRequestException(
        'Para archivar esta inversión, su última valoración debe ser 0.',
      );
    }

    const archived = await this.prisma.investmentAsset.update({
      where: { id },
      data: { archived: true },
    });

    await this.recalcInvestmentWalletBalance(userId);
    return archived;
  }

  // =============================
  // Valuations (Snapshots)
  // =============================
async createValuation(userId: number, dto: CreateInvestmentValuationDto) {
  await this.assertAssetOwned(userId, dto.assetId);

  const rawDate = new Date(dto.date);
  if (Number.isNaN(rawDate.getTime())) throw new BadRequestException('Invalid date');
  const date = this.startOfUtcDay(rawDate);

  const valueNumber = this.parseNonNegative(dto.value, 'value');

  const value = new Prisma.Decimal(valueNumber); // ✅ conversión aquí
  const currency = this.normalizeCurrency(dto.currency, 'EUR');

  const valuation = await this.prisma.$transaction(async (tx) => {
    const v = await this.upsertValuationSnapshotTx(tx, userId, {
      assetId: dto.assetId,
      date,
      value,
      currency,
      // unitPrice/quantity si aplica en createValuation
    });
    return v;
  });

  await this.recalcInvestmentWalletBalance(userId);
  return valuation;
}

async createValuationsBatch(userId: number, dto: CreateInvestmentValuationsBatchDto) {
  const rawDate = new Date(dto.date);
  if (Number.isNaN(rawDate.getTime())) throw new BadRequestException('Invalid date');
  const date = this.startOfUtcDay(rawDate);

  const items = Array.isArray(dto.items) ? dto.items : [];
  if (!items.length) throw new BadRequestException('items is required');

  const normalized = items.map((it) => ({
    assetId: this.requireInt(it.assetId, 'assetId'),
    value: this.parseNonNegative(it.value, 'value'),
    currency: this.normalizeCurrency(it.currency, 'EUR'),
  }));

  const uniqueAssetIds = Array.from(new Set(normalized.map((x) => x.assetId)));
  await Promise.all(uniqueAssetIds.map((assetId) => this.assertAssetOwned(userId, assetId)));

  const valuations = await this.prisma.$transaction(async (tx) => {
    return Promise.all(
      normalized.map((it) =>
        this.upsertValuationSnapshotTx(tx, userId, {
          assetId: it.assetId,
          date,
          value: new Prisma.Decimal(it.value),
          currency: it.currency,
        }),
      ),
    );
  });

  await this.recalcInvestmentWalletBalance(userId);
  return { count: valuations.length, valuations };
}

  public async upsertValuationSnapshotTx(
  tx: Tx,
  userId: number,
  dto: {
    assetId: number;
    date: Date;
    value: Prisma.Decimal;
    currency: string;
    unitPrice?: Prisma.Decimal | null;
    quantity?: Prisma.Decimal | null;
    source?: string | null;
  },
) {
  return tx.investmentValuationSnapshot.upsert({
    where: {
      userId_assetId_date: { userId, assetId: dto.assetId, date: dto.date },
    },
    update: {
      value: dto.value,
      currency: dto.currency,
      unitPrice: dto.unitPrice ?? null,
      quantity: dto.quantity ?? null,
      source: dto.source ?? MANUAL_SOURCE,
      active: true,
    },
    create: {
      userId,
      assetId: dto.assetId,
      date: dto.date,
      value: dto.value,
      currency: dto.currency,
      unitPrice: dto.unitPrice ?? null,
      quantity: dto.quantity ?? null,
      source: dto.source ?? MANUAL_SOURCE,
      active: true,
    },
  });
}


  async listValuations(userId: number, assetId?: number) {
    if (assetId !== undefined) {
      if (!Number.isInteger(assetId)) throw new BadRequestException('Invalid assetId');
      await this.assertAssetOwned(userId, assetId);
    }

    return this.prisma.investmentValuationSnapshot.findMany({
      where: {
        userId,
        active: true,
        ...(assetId !== undefined ? { assetId } : {}),
      },
      orderBy: { date: 'asc' },
    });
  }

  async getValuationById(userId: number, id: number) {
    const v = await this.prisma.investmentValuationSnapshot.findFirst({
      where: { id, userId, active: true },
    });

    if (!v) throw new NotFoundException('Valoración no encontrada');
    return v;
  }

  async updateValuation(userId: number, id: number, dto: UpdateInvestmentValuationDto) {
    if (!Number.isInteger(id)) throw new BadRequestException('Invalid valuation id');

    const existing = await this.prisma.investmentValuationSnapshot.findFirst({
      where: { id, userId, active: true },
    });
    if (!existing) throw new NotFoundException('Valuation snapshot not found');

    if (dto.assetId !== undefined) {
      if (!Number.isInteger(dto.assetId)) throw new BadRequestException('Invalid assetId');
      await this.assertAssetOwned(userId, dto.assetId);
    }

    const data: any = {};

    if (dto.assetId !== undefined) data.assetId = dto.assetId;

    if (dto.date !== undefined) {
      const raw = new Date(dto.date);
      if (Number.isNaN(raw.getTime())) throw new BadRequestException('Invalid date');
      data.date = this.startOfUtcDay(raw);
    }

    if (dto.value !== undefined) data.value = this.parseNonNegative(dto.value, 'value');
    if (dto.currency !== undefined) data.currency = this.normalizeCurrency(dto.currency, 'EUR');

    const updated = await this.prisma.investmentValuationSnapshot.update({ where: { id }, data });

    await this.recalcInvestmentWalletBalance(userId);
    return updated;
  }

  async deleteValuation(userId: number, id: number) {
    if (!Number.isInteger(id)) throw new BadRequestException('Invalid valuation id');

    const existing = await this.prisma.investmentValuationSnapshot.findFirst({
      where: { id, userId, active: true },
    });
    if (!existing) throw new NotFoundException('Valuation snapshot not found');

    const deleted = await this.prisma.investmentValuationSnapshot.update({
      where: { id },
      data: { active: false },
    });

    await this.recalcInvestmentWalletBalance(userId);
    return deleted;
  }

  // =============================
  // Import valoraciones desde Excel
  // =============================
  // Celdas numéricas "limpias" (number de Excel) o texto tipo "577,39$" /
  // "1.234,56 €" / "$577.39" (p. ej. una columna de cripto pegada como texto
  // con el signo $ incluido, en vez de un número con formato de moneda).
  private parseImportCellValue(raw: any): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string') return null;

    const trimmed = raw.trim();
    if (!trimmed) return null;

    let cleaned = trimmed.replace(/[^0-9,.-]/g, '');
    if (!cleaned) return null;

    if (cleaned.includes(',') && cleaned.includes('.')) {
      // Asume formato ES: "." miles, "," decimal.
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else if (cleaned.includes(',')) {
      cleaned = cleaned.replace(',', '.');
    }

    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }

  parseValuationImportFile(buffer: Buffer) {
    let workbook: any;
    try {
      workbook = XLSX.read(buffer, { type: 'buffer', cellDates: true });
    } catch {
      throw new BadRequestException('No se pudo leer el archivo. ¿Es un Excel válido?');
    }

    const sheetName = workbook.SheetNames[0];
    const sheet = sheetName ? workbook.Sheets[sheetName] : null;
    if (!sheet) throw new BadRequestException('El archivo no tiene hojas');

    const aoa: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true, defval: null });
    if (!aoa.length) throw new BadRequestException('El archivo está vacío');

    // Fila de cabecera: la primera con al menos 2 celdas de texto no vacías
    // (las primeras filas de un export manual pueden venir vacías).
    let headerRowIndex = 0;
    for (let i = 0; i < Math.min(aoa.length, 10); i++) {
      const textCells = (aoa[i] || []).filter((c) => typeof c === 'string' && c.trim());
      if (textCells.length >= 2) {
        headerRowIndex = i;
        break;
      }
    }

    const headerRow = aoa[headerRowIndex] || [];
    // columnIndex -> nombre de columna, saltando vacías y "Total" (columna calculada)
    const columnIndexes: { index: number; name: string }[] = [];
    headerRow.forEach((cell, idx) => {
      if (idx === 0) return; // columna 0 = fecha
      const name = typeof cell === 'string' ? cell.trim() : '';
      if (!name) return;
      if (name.toLowerCase() === 'total') return;
      columnIndexes.push({ index: idx, name });
    });

    if (!columnIndexes.length) {
      throw new BadRequestException('No se detectaron columnas de activos en el archivo');
    }

    const rows: { date: string; values: Record<string, number | null> } [] = [];
    for (let r = headerRowIndex + 1; r < aoa.length; r++) {
      const row = aoa[r] || [];
      const rawDate = row[0];
      const date = rawDate instanceof Date && !Number.isNaN(rawDate.getTime()) ? rawDate : null;
      if (!date) continue; // filas sin fecha (huecos, notas, etc.)

      const values: Record<string, number | null> = {};
      let hasAny = false;
      for (const col of columnIndexes) {
        const raw = row[col.index];
        const num = this.parseImportCellValue(raw);
        values[col.name] = num;
        if (num !== null) hasAny = true;
      }
      if (!hasAny) continue; // fila completamente vacía

      rows.push({ date: this.startOfUtcDay(date).toISOString().slice(0, 10), values });
    }

    if (!rows.length) {
      throw new BadRequestException('No se detectaron filas con datos en el archivo');
    }

    return {
      columns: columnIndexes.map((c) => c.name),
      rows,
      dateRange: { from: rows[0].date, to: rows[rows.length - 1].date },
    };
  }

  async commitValuationsImport(
    userId: number,
    dto: {
      mapping: Record<string, { assetId: number; currency?: string }>;
      rows: { date: string; values: Record<string, number | null> }[];
    },
  ) {
    const mappingEntries = Object.entries(dto.mapping || {}).filter(
      ([, m]) => m && Number.isInteger(Number(m.assetId)),
    );
    if (!mappingEntries.length) {
      throw new BadRequestException('No hay ninguna columna mapeada a un activo');
    }

    const uniqueAssetIds = Array.from(new Set(mappingEntries.map(([, m]) => Number(m.assetId))));
    await Promise.all(uniqueAssetIds.map((assetId) => this.assertAssetOwned(userId, assetId)));

    type Write = { assetId: number; date: Date; value: Prisma.Decimal; currency: string };
    const writes: Write[] = [];

    for (const row of dto.rows || []) {
      const rawDate = new Date(row.date);
      if (Number.isNaN(rawDate.getTime())) continue;
      const date = this.startOfUtcDay(rawDate);

      for (const [columnName, m] of mappingEntries) {
        const value = row.values?.[columnName];
        if (value === null || value === undefined || !Number.isFinite(value)) continue;
        if (value < 0) continue;
        writes.push({
          assetId: Number(m.assetId),
          date,
          value: new Prisma.Decimal(value),
          currency: this.normalizeCurrency(m.currency, 'EUR'),
        });
      }
    }

    if (!writes.length) {
      throw new BadRequestException('No hay ninguna valoración que importar con ese mapeo');
    }

    await this.prisma.$transaction(
      async (tx) => {
        for (const w of writes) {
          await this.upsertValuationSnapshotTx(tx, userId, {
            assetId: w.assetId,
            date: w.date,
            value: w.value,
            currency: w.currency,
            source: 'excel_import',
          });
        }
      },
      { timeout: 120_000 },
    );

    await this.recalcInvestmentWalletBalance(userId);

    const byAsset = uniqueAssetIds.map((assetId) => ({
      assetId,
      count: writes.filter((w) => w.assetId === assetId).length,
    }));

    const dates = writes.map((w) => w.date.toISOString().slice(0, 10)).sort();
    return {
      count: writes.length,
      byAsset,
      dateRange: { from: dates[0], to: dates[dates.length - 1] },
    };
  }

  // =============================
  // Summary (cash flows vs book allocation)
  // =============================
  /** Fila de resumen de un activo (la misma forma en /summary y en /assets/:id/summary). */
  private buildSummaryRow(
    a: {
      id: number; name: string; abbreviation?: string | null; identificator?: string | null; description?: string | null;
      type: any; riskType?: any; currency: string; quantity?: any; initialInvested?: any;
      initialIsExternal?: boolean;
    },
    aAgg: { cashIn: number; cashOut: number; externalIn: number },
    currentValue: number,
    lastValuationDate: Date | null,
    periods: ReturnType<typeof calculateAssetPeriodReturns> extends Map<number, infer V> ? V | undefined : never,
  ) {
    const initial = Number(a.initialInvested ?? 0);

    const totalContributed = initial + aAgg.cashIn; // capital aportado (propio + de terceros)
    const externalContributed = (a.initialIsExternal ? initial : 0) + aAgg.externalIn; // parte que puso un tercero
    const totalWithdrawn = aAgg.cashOut;            // true cash withdrawn
    const netContributed = totalContributed - totalWithdrawn;
    const pnl = currentValue - netContributed; // PnL vs true net cash contributed

    return {
      id: a.id,
      name: a.name,
      abbreviation: a.abbreviation ?? null,
      identificator: a.identificator ?? null,
      description: a.description,
      type: a.type,
      riskType: a.riskType,
      currency: a.currency,
      quantity: Number(a.quantity ?? 0),

      totalContributed,
      externalContributed,
      totalWithdrawn,
      netContributed,

      invested: netContributed, // kept for backward compatibility: "true invested"
      currentValue,
      pnl,
      returnPct: netContributed > 1e-9 ? pnl / netContributed : null,
      // Rentabilidad del mes natural en curso y del año en curso (sin contar aportaciones/retiradas).
      monthReturnPct: periods?.month.returnPct ?? null,
      monthProfit: periods?.month.profit ?? 0,
      ytdReturnPct: periods?.ytd.returnPct ?? null,
      ytdProfit: periods?.ytd.profit ?? 0,
      // Último día valorado (hoy o ayer); null si no hay dato reciente o no hay cierre previo.
      dayReturnPct: periods?.day?.returnPct ?? null,
      dayProfit: periods?.day?.profit ?? null,
      lastValuationDate,
    };
  }

  /**
   * Resumen de UN activo, también si está archivado (/summary solo recoge los activos vivos). Es lo que
   * necesita la pantalla de detalle: un activo vendido y archivado debe verse a 0 con su resultado, no
   * con el capital inicial y la fecha de hoy.
   */
  async getAssetSummary(userId: number, assetId: number) {
    const asset = await this.prisma.investmentAsset.findFirst({
      where: { id: assetId, userId },
      select: {
        id: true, name: true, abbreviation: true, identificator: true, description: true, type: true,
        riskType: true, currency: true, quantity: true, initialInvested: true, initialIsExternal: true, createdAt: true,
      },
    });
    if (!asset) throw new NotFoundException('Investment asset not found');

    const asOf = new Date();
    const [operations, valuations] = await Promise.all([
      this.prisma.investmentOperation.findMany({
        where: { userId, assetId, active: true, date: { lte: asOf } },
        select: { id: true, assetId: true, type: true, date: true, amount: true, fee: true, isExternal: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.investmentValuationSnapshot.findMany({
        where: { userId, assetId, active: true, date: { lte: asOf } },
        select: { id: true, assetId: true, date: true, value: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const inputs = {
      assets: [{ id: asset.id, createdAt: asset.createdAt, initialInvested: Number(asset.initialInvested || 0), initialIsExternal: asset.initialIsExternal }],
      operations: operations.map((o) => ({ ...o, type: String(o.type), amount: Number(o.amount || 0), fee: Number(o.fee || 0) })),
      valuations: valuations.map((v) => ({ ...v, value: Number(v.value || 0) })),
    };
    const performance = buildPortfolioPerformanceSeries({ ...inputs, asOf });
    const periods = calculateAssetPeriodReturns({ ...inputs, asOf }).get(asset.id);

    const agg = { cashIn: 0, cashOut: 0, externalIn: 0 };
    for (const o of inputs.operations) {
      const flow = externalFlowForOperation(o);
      if (flow > 0) {
        agg.cashIn += flow;
        if (o.isExternal) agg.externalIn += flow;
      }
      else if (flow < 0) agg.cashOut += Math.abs(flow);
    }
    const lastValuation = valuations.reduce<Date | null>((best, v) => (!best || v.date > best ? v.date : best), null);

    return this.buildSummaryRow(asset, agg, performance.assetValues.get(asset.id) ?? 0, lastValuation, periods);
  }

  async getSummary(userId: number) {
    const asOf = new Date();
    const assets = await this.prisma.investmentAsset.findMany({
      where: { userId, active: true, archived: false },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        abbreviation: true,
        identificator: true,
        description: true,
        type: true,
        riskType: true,
        currency: true,
        quantity: true,
        initialInvested: true,
        initialIsExternal: true,
      },
    });

    const assetIds = assets.map((a) => a.id);
    if (assetIds.length === 0) {
      return {
        totalInvested: 0,
        totalCurrentValue: 0,
        totalPnL: 0,
        totalContributed: 0,
        totalExternalContributed: 0,
        totalWithdrawn: 0,
        totalNetContributed: 0,
        returnPct: 0,
        asOf: asOf.toISOString(),
        assets: [],
      };
    }

    const [ops, latestDates, performance] = await Promise.all([
      this.prisma.investmentOperation.findMany({
        where: { userId, active: true, assetId: { in: assetIds }, date: { lte: asOf } },
        select: { id: true, assetId: true, type: true, amount: true, fee: true, date: true, isExternal: true },
      }),
      this.prisma.investmentValuationSnapshot.groupBy({
        by: ['assetId'],
        where: { userId, active: true, assetId: { in: assetIds }, date: { lte: asOf } },
        _max: { date: true },
      }),
      this.getPortfolioPerformanceData(userId, asOf),
    ]);

    const agg = new Map<
      number,
      { cashIn: number; cashOut: number; externalIn: number }
    >();

    for (const o of ops) {
      const flow = externalFlowForOperation({
        ...o,
        type: String(o.type),
        amount: Number(o.amount || 0),
        fee: Number(o.fee || 0),
      });
      const prev = agg.get(o.assetId) ?? { cashIn: 0, cashOut: 0, externalIn: 0 };
      if (flow > 0) {
        prev.cashIn += flow;
        if (o.isExternal) prev.externalIn += flow;
      }
      else if (flow < 0) prev.cashOut += Math.abs(flow);
      agg.set(o.assetId, prev);
    }

    const latestPairs = latestDates
      .filter((r) => r._max.date)
      .map((r) => ({ assetId: r.assetId, date: r._max.date! }));

    const latestSnapshots = latestPairs.length
      ? await this.prisma.investmentValuationSnapshot.findMany({
          where: { userId, active: true, OR: latestPairs },
          select: { assetId: true, value: true, date: true, currency: true },
        })
      : [];

    const snapshotMap = new Map<number, { value: number; date: Date; currency: string }>();
    for (const s of latestSnapshots) {
      const prev = snapshotMap.get(s.assetId);
      if (!prev || s.date > prev.date) snapshotMap.set(s.assetId, { value: Number(s.value ?? 0), date: s.date, currency: s.currency });
    }

    const periodReturns = calculateAssetPeriodReturns({ ...performance.inputs, asOf });

    const baseCurrency = (await this.prisma.user.findUnique({ where: { id: userId }, select: { currency: true } }))?.currency ?? 'EUR';

    const perAssetNative = assets.map((a) =>
      this.buildSummaryRow(
        a,
        agg.get(a.id) ?? { cashIn: 0, cashOut: 0, externalIn: 0 },
        performance.assetValues.get(a.id) ?? 0,
        snapshotMap.get(a.id)?.date ?? null,
        periodReturns.get(a.id),
      ),
    );

    // Valor de cada activo en la moneda base (tipo actual); el resto de campos sigue en la moneda del activo.
    const perAsset = await Promise.all(
      perAssetNative.map(async (row) => ({
        ...row,
        currentValueBase: await sumInBaseCurrency([{ value: row.currentValue, currency: row.currency }], baseCurrency, this.currency),
      })),
    );


    // Los activos pueden estar en monedas distintas (p.ej. AAPL en USD). Se
    // consolidan a la moneda base del usuario con el tipo ACTUAL — igual que
    // el saldo de una Wallet — sin tocar returnPct, que sigue calculándose
    // por activo sin conversión (ver limitación anotada en el plan:
    // totalCurrentValue, que sale de esa misma función, todavía no consolida
    // por moneda).
    const totalContributed = await sumInBaseCurrency(perAsset.map((x) => ({ value: x.totalContributed, currency: x.currency })), baseCurrency, this.currency);
    const totalExternalContributed = await sumInBaseCurrency(perAsset.map((x) => ({ value: x.externalContributed, currency: x.currency })), baseCurrency, this.currency);
    const totalWithdrawn = await sumInBaseCurrency(perAsset.map((x) => ({ value: x.totalWithdrawn, currency: x.currency })), baseCurrency, this.currency);
    const totalNetContributed = totalContributed - totalWithdrawn;

    const lastPerformancePoint = performance.points.at(-1);
        const totalCurrentValue = lastPerformancePoint?.equity ?? 0;
    const totalPnL = totalCurrentValue - totalNetContributed;

    return {
      totalInvested: totalNetContributed,
      totalCurrentValue,
      totalPnL,
      totalContributed,
      totalExternalContributed,
      totalWithdrawn,
      totalNetContributed,
      returnPct: totalNetContributed > 1e-9 ? totalPnL / totalNetContributed : null,
      asOf: asOf.toISOString(),
      assets: perAsset,
    };
  }

  // =============================
  // Time series: per-asset
  // =============================
  async getAssetSeries(userId: number, assetId: number) {
    const asset = await this.prisma.investmentAsset.findFirst({
      where: { id: assetId, userId },
      select: { id: true, createdAt: true, initialInvested: true, initialIsExternal: true, currency: true },
    });
    if (!asset) throw new NotFoundException('Investment asset not found');

    const asOf = new Date();
    const [operations, valuations] = await Promise.all([
      this.prisma.investmentOperation.findMany({
        where: { userId, assetId, active: true, date: { lte: asOf } },
        select: { id: true, assetId: true, type: true, date: true, amount: true, fee: true, isExternal: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.investmentValuationSnapshot.findMany({
        where: { userId, assetId, active: true, date: { lte: asOf } },
        select: { id: true, assetId: true, date: true, value: true },
        orderBy: [{ date: 'asc' }, { id: 'asc' }],
      }),
    ]);

    const normalizedOperations = operations.map((operation) => ({
      ...operation,
      type: String(operation.type),
      amount: Number(operation.amount || 0),
      fee: Number(operation.fee || 0),
    }));
    const operationTypesByDay = new Map<string, string[]>();
    normalizedOperations.forEach((operation) => {
      const key = operation.date.toISOString().slice(0, 10);
      operationTypesByDay.set(key, [...(operationTypesByDay.get(key) ?? []), operation.type]);
    });

    const performance = buildPortfolioPerformanceSeries({
      assets: [{
        id: asset.id,
        createdAt: asset.createdAt,
        initialInvested: Number(asset.initialInvested || 0),
        initialIsExternal: asset.initialIsExternal,
      }],
      operations: normalizedOperations,
      valuations: valuations.map((valuation) => ({
        ...valuation,
        value: Number(valuation.value || 0),
      })),
      asOf,
    });

    return performance.points.map((point) => ({
      date: point.date,
      value: point.equity,
      currency: asset.currency,
      invested: point.netContributions,
      result: point.result,
      dailyReturn: point.dailyReturn,
      returnPct: point.twr,
      externalFlow: point.externalFlow,
      operationTypes: operationTypesByDay.get(point.date) ?? [],
    }));
  }

  // =============================
  // Time series: portfolio total (daily)
  // =============================
  private toDayKeyUTC(d: Date) {
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  private addUtcDays(d: Date, days: number) {
    const x = new Date(d);
    x.setUTCDate(x.getUTCDate() + days);
    return x;
  }

  async getPortfolioTimeline(userId: number, days: number | null = 90, requestedAsOf?: Date) {
    const now = new Date();
    const asOf = requestedAsOf && Number.isFinite(requestedAsOf.getTime()) && requestedAsOf < now
      ? requestedAsOf
      : now;
    const performance = await this.getPortfolioPerformanceData(userId, asOf);
    let points = performance.points;

    if (days != null) {
      const n = Math.max(1, Math.floor(Number(days) || 90));
      const cutoff = addPerformanceUtcDays(startOfPerformanceUtcDay(asOf), -n + 1)
        .toISOString()
        .slice(0, 10);
      const firstInside = points.findIndex((point) => point.date >= cutoff);
      if (firstInside > 0) points = points.slice(firstInside - 1);
      else if (firstInside < 0) points = points.slice(-1);
    }

    return { asOf: asOf.toISOString(), points };
  }

  /** La serie de la cartera y la de cada activo (en su moneda) con una sola lectura de operaciones y valoraciones. */
  async getPortfolioAndAssetSeries(userId: number, asOf = new Date()) {
    const { points, inputs } = await this.getPortfolioPerformanceData(userId, asOf);
    const assets = new Map(
      inputs.assets.map((asset) => [
        asset.id,
        buildPortfolioPerformanceSeries({
          assets: [asset],
          operations: inputs.operations.filter((o) => o.assetId === asset.id),
          valuations: inputs.valuations.filter((v) => v.assetId === asset.id),
          asOf,
        }).points,
      ]),
    );
    return { points, assets };
  }

// =============================
// Operaciones (movimientos de inversión)
// =============================
//
// Idea general del módulo:
// - Cada operación de inversión genera (casi siempre) 2 cosas:
//   1) Un "Transaction" (registro contable general) para que aparezca en el histórico
//   2) Un "InvestmentOperation" (registro específico) para poder calcular cartera/inversiones
//
// - Todas las operaciones se ejecutan en una transacción de BD (prisma.$transaction)
//   para que NO se quede nada a medias si algo falla.
//
// - Tras cada operación, recalculamos el balance de la "wallet" de inversión
//   (una wallet especial que agrupa el valor total invertido).
//
// Nota importante sobre fees/comisiones:
// - En "deposit" y "buy": el dinero sale de cash, y la comisión también => outflow = amount + fee
// - En "withdraw" y "sell": aquí asumimos que dto.amount es NETO (lo que recibe el usuario),
//   y fee es informativo a menos que modeles también el "bruto".


/**
 * DEPOSIT: cash -> investment (entrada a inversión)
 * - Usuario mete dinero desde una wallet de cash hacia la wallet de inversión.
 * - La comisión (fee) se paga también desde la wallet de cash.
 * - En Transaction guardamos el total que salió de cash (amount + fee).
 * - En InvestmentOperation guardamos:
 *   - amount = principal (lo invertido)
 *   - fee = comisión
 */
async depositAsset(userId: number, assetId: number, dto: any) {
  // 1) Seguridad: el asset debe ser del usuario
  await this.assertAssetOwned(userId, assetId);

  // 2) Parseos/validaciones
  const amount = this.parseAmount(dto.amount, 'amount'); // principal invertido
  const fee = this.parseFee(dto.fee);                    // comisión (>= 
  const quantity = this.parseQuantity(dto.quantity)
  const date = this.parseDate(dto.date);                 // fecha válida

  // 3) Origen: wallet de cash (de dónde sale el dinero)
  const fromWalletId = this.requireInt(dto.fromWalletId, 'fromWalletId');
  await this.assertWalletKind(userId, fromWalletId, 'cash'); // debe ser wallet tipo cash

  // 4) Destino: wallet única de inversión (centralizada)
  const invWalletId = await this.getSingleInvestmentWallet(userId);

  // 5) Descripción por defecto
  const description = dto.description?.trim() || 'Deposit investment';

  // 6) Ejecutamos todo atómico
  const result = await this.prisma.$transaction(async (tx) => {
    // fee se paga desde cash: total que sale de cash
    const totalOutflow = amount + fee;

    // 6.1) Actualizamos balance de cash de forma atómica (decrement)
    await this.atomicDecrementCashWallet(tx, userId, fromWalletId, totalOutflow);

    // 6.2) Creamos la transacción "general" (para historial)
    // - amount = totalOutflow porque es lo que salió de cash realmente
    const createdTx = await tx.transaction.create({
      data: {
        userId,
        type: 'transfer',              // lo modelas como transferencia entre wallets
        amount: totalOutflow,          // salida total (principal + fee)
        description,
        date,
        fromWalletId,
        toWalletId: invWalletId,       // entra a la wallet de inversión
        investmentAssetId: assetId,    // vinculado al asset
        active: true,
        source: 'investment',          // etiqueta para diferenciar origen
      },
    });

    // 6.3) Creamos la operación de inversión (detalle financiero)
    const op = await tx.investmentOperation.create({
      data: {
        userId,
        assetId,
        type: 'buy' as any,
        date,
        amount,                        // SOLO principal
        quantity,
        fee,                           // comisión
        transactionId: createdTx.id,   // enlace con Transaction
        active: true,
      },
    });

    if (quantity) {
      await this.adjustAssetQuantityTx(tx, userId, assetId, quantity); // +quantity
    }


    return { transaction: createdTx, operation: op };
  });

  // 7) Recalcular la wallet de inversión (para reflejar el valor total)
  await this.recalcInvestmentWalletBalance(userId);


  return result;
}


/**
 * WITHDRAW: investment -> cash (salida desde inversión)
 * - Usuario retira dinero desde la wallet de inversión hacia una wallet de cash.
 * - SUPOSICIÓN: dto.amount es NETO (lo que el usuario recibe).
 * - fee se guarda como informativo (si quieres "bruto", necesitas modelarlo aparte).
 */
async withdrawAsset(userId: number, assetId: number, dto: any) {
  await this.assertAssetOwned(userId, assetId);

  const amountNet = this.parseAmount(dto.amount, 'amount'); // neto recibido
  const fee = this.parseFee(dto.fee);                       // informativo (si no modelas bruto)
  const date = this.parseDate(dto.date);
  const quantity = this.parseQuantity(dto.quantity)

  // Wallet destino: cash
  const toWalletId = this.requireInt(dto.toWalletId, 'toWalletId');
  await this.assertWalletKind(userId, toWalletId, 'cash');

  // Wallet origen: inversión
  const invWalletId = await this.getSingleInvestmentWallet(userId);

  const description = dto.description?.trim() || 'Withdraw investment';

  const result = await this.prisma.$transaction(async (tx) => {
    // 1) Creamos Transaction general (transferencia investment -> cash)
    const createdTx = await tx.transaction.create({
      data: {
        userId,
        type: 'transfer',
        amount: amountNet,             // aquí guardas lo que realmente llega (neto)
        description,
        date,
        fromWalletId: invWalletId,
        toWalletId,
        investmentAssetId: assetId,
        active: true,
        source: 'investment',
      },
    });

    // 2) Creamos InvestmentOperation específica
    const op = await tx.investmentOperation.create({
      data: {
        userId,
        assetId,
        type: 'sell' as any,
        date,
        quantity,
        amount: amountNet,             // guardas neto
        fee,                           // informativo
        transactionId: createdTx.id,
        active: true,
      },
    });

    // 3) Incrementamos el cash wallet porque el usuario recibe dinero
    await tx.wallet.update({
      where: { id: toWalletId },
      data: { balance: { increment: amountNet } },
    });

    if (quantity) {
      await this.adjustAssetQuantityTx(tx, userId, assetId, quantity.neg()); // -quantity
    }


    return { transaction: createdTx, operation: op };
  });

  await this.recalcInvestmentWalletBalance(userId);
  return result;
}


/**
 * BUY: cash -> investment (compra de un asset)
 * - Similar a deposit, pero semánticamente es una "compra".
 * - Sale cash: amount + fee
 * - En Transaction registras total outflow
 * - En InvestmentOperation: tipo buy, amount principal y fee
 */
async buyAsset(userId: number, assetId: number, dto: any) {
  await this.assertAssetOwned(userId, assetId);

  const amount = this.parseAmount(dto.amount, 'amount'); // principal
  const fee = this.parseFee(dto.fee);
  const date = this.parseDate(dto.date);
  const quantity = this.parseQuantity(dto.quantity)

  if (dto.isExternal === true) {
    return this.createExternalContribution(userId, assetId, { amount, fee, date, quantity });
  }

  const fromWalletId = this.requireInt(dto.fromWalletId, 'fromWalletId');
  await this.assertWalletKind(userId, fromWalletId, 'cash');

  const invWalletId = await this.getSingleInvestmentWallet(userId);

  const description = dto.description?.trim() || 'Buy asset';

  const result = await this.prisma.$transaction(async (tx) => {
    // Total que sale de cash = principal + comisión
    const totalOutflow = amount + fee;

    // Decremento atómico de cash
    await this.atomicDecrementCashWallet(tx, userId, fromWalletId, totalOutflow);

    // Transaction general (transfer cash -> inv)
    const createdTx = await tx.transaction.create({
      data: {
        userId,
        type: 'transfer',
        amount: totalOutflow,
        description,
        date,
        fromWalletId,
        toWalletId: invWalletId,
        investmentAssetId: assetId,
        active: true,
        source: 'investment',
      },
    });

    // Operation específica buy
    const op = await tx.investmentOperation.create({
      data: {
        userId,
        assetId,
        type: 'buy' as any,
        date,
        quantity,
        amount,                      // principal
        fee,                         // comisión
        transactionId: createdTx.id,
        active: true,
      },
    });

        if (quantity) {
      await this.adjustAssetQuantityTx(tx, userId, assetId, quantity); // +quantity
    }


    return { transaction: createdTx, operation: op };
  });

  await this.recalcInvestmentWalletBalance(userId);
  return result;
}


/**
 * Aportación externa: el dinero lo pone un tercero (p. ej. la empresa del usuario).
 * Es una compra a todos los efectos de rentabilidad y participaciones, pero sin Transaction ni cuenta de origen:
 * no toca el efectivo ni cuenta como gasto o ahorro.
 */
private async createExternalContribution(
  userId: number,
  assetId: number,
  data: { amount: number; fee: number; date: Date; quantity: Prisma.Decimal | null },
) {
  const operation = await this.prisma.$transaction(async (tx) => {
    const op = await tx.investmentOperation.create({
      data: { userId, assetId, type: 'buy', ...data, isExternal: true, active: true },
    });
    if (data.quantity) await this.adjustAssetQuantityTx(tx, userId, assetId, data.quantity);
    return op;
  });

  await this.recalcInvestmentWalletBalance(userId);
  return { transaction: null, operation };
}

/**
 * SELL: investment -> cash (venta de un asset)
 * - SUPOSICIÓN: dto.amount es NETO recibido.
 * - Crea Transaction transfer investment -> cash con amountNet
 * - Crea InvestmentOperation tipo sell con amountNet y fee informativo
 * - Incrementa la wallet de cash
 */
async sellAsset(userId: number, assetId: number, dto: any) {
  await this.assertAssetOwned(userId, assetId);

  const amountNet = this.parseAmount(dto.amount, 'amount');
  const fee = this.parseFee(dto.fee); // informativo a menos que modeles bruto
  const date = this.parseDate(dto.date);
  const quantity = this.parseQuantity(dto.quantity)

  const toWalletId = this.requireInt(dto.toWalletId, 'toWalletId');
  await this.assertWalletKind(userId, toWalletId, 'cash');

  const invWalletId = await this.getSingleInvestmentWallet(userId);

  const description = dto.description?.trim() || 'Sell investment';

  const result = await this.prisma.$transaction(async (tx) => {
    // Transaction general
    const createdTx = await tx.transaction.create({
      data: {
        userId,
        type: 'transfer',
        amount: amountNet,
        description,
        date,
        fromWalletId: invWalletId,
        toWalletId,
        investmentAssetId: assetId,
        active: true,
        source: 'investment',
      },
    });

    // Operation específica sell
    const op = await tx.investmentOperation.create({
      data: {
        userId,
        assetId,
        type: 'sell' as any,
        date,
        quantity,
        amount: amountNet,
        fee,
        transactionId: createdTx.id,
        active: true,
      },
    });

    // El usuario recibe cash => incrementamos wallet destino
    await tx.wallet.update({
      where: { id: toWalletId },
      data: { balance: { increment: amountNet } },
    });

    if (quantity) {
      await this.adjustAssetQuantityTx(tx, userId, assetId, quantity.neg()); // -quantity
    }


    return { transaction: createdTx, operation: op };
  });

  await this.recalcInvestmentWalletBalance(userId);
  return result;
}


/**
 * SWAP: asset A -> asset B (sin mover wallets)
 * - Intercambio entre dos assets.
 * - No se crea Transaction general (porque no hay cash involved).
 * - Se crean 2 InvestmentOperation:
 *   - swap_out: sale del asset A
 *   - swap_in : entra al asset B
 * - Ambas comparten swapGroupId para vincularlas y poder borrar el swap "como unidad".
 */
async swapAssets(userId: number, dto: any) {
  // 1) IDs de assets
  const fromAssetId = this.requireInt(dto.fromAssetId, 'fromAssetId');
  const toAssetId = this.requireInt(dto.toAssetId, 'toAssetId');

  // 2) No tiene sentido swappear el mismo asset
  if (fromAssetId === toAssetId) {
    throw new BadRequestException('fromAssetId and toAssetId must be different');
  }

  // 3) Seguridad: ambos assets deben ser del usuario
  await this.assertAssetOwned(userId, fromAssetId);
  await this.assertAssetOwned(userId, toAssetId);

  // 3b) Monedas distintas (p. ej. USD -> EUR): el importe de entrada NO se puede asumir igual al de salida.
  const legs = await this.prisma.investmentAsset.findMany({
    where: { id: { in: [fromAssetId, toAssetId] }, userId },
    select: { id: true, currency: true },
  });
  const currencyOf = (id: number) => String(legs.find((l) => l.id === id)?.currency ?? '').trim().toUpperCase();
  const fromCurrency = currencyOf(fromAssetId);
  const toCurrency = currencyOf(toAssetId);
  if (fromCurrency && toCurrency && fromCurrency !== toCurrency && (dto.amountIn === undefined || dto.amountIn === null)) {
    throw new BadRequestException(
      `Los activos tienen monedas distintas (${fromCurrency} → ${toCurrency}): indica amountIn, el importe que entra en ${toCurrency}.`,
    );
  }

  // 4) Cantidades
  const amountOut = this.parseAmount(dto.amountOut, 'amountOut'); // lo que "sale" del asset A

  // amountIn: si no viene, usamos amountOut (swap 1:1 por defecto)
  const amountIn = Number(dto.amountIn ?? dto.amountOut);
  if (!Number.isFinite(amountIn) || amountIn <= 0) {
    throw new BadRequestException('Invalid amountIn');
  }

  const fee = this.parseFee(dto.fee);
  const date = this.parseDate(dto.date);

  // Participaciones (opcionales): salen del activo origen y entran en el destino. `quantity` suelto = las que salen.
  const quantityOut = this.parseQuantity(dto.quantityOut ?? dto.quantity);
  const quantityIn = this.parseQuantity(dto.quantityIn);

  // 5) swapGroupId: permite agrupar las dos patas del swap
  const swapGroupId =
    (dto.swapGroupId && String(dto.swapGroupId).trim()) ||
    `swap_${userId}_${Date.now()}_${Math.random().toString(16).slice(2)}`;

  const result = await this.prisma.$transaction(async (tx) => {
    // Pata de salida (asset A)
    const outOp = await tx.investmentOperation.create({
      data: {
        userId,
        assetId: fromAssetId,
        type: 'swap_out' as any,
        date,
        amount: Math.abs(amountOut),
        quantity: quantityOut,
        fee,              // asignamos fee al out leg (decisión de modelado)
        swapGroupId,
        active: true,
      },
    });

    // Pata de entrada (asset B)
    const inOp = await tx.investmentOperation.create({
      data: {
        userId,
        assetId: toAssetId,
        type: 'swap_in' as any,
        date,
        amount: Math.abs(amountIn),
        quantity: quantityIn,
        fee: 0,           // fee ya lo imputamos al out leg
        swapGroupId,
        active: true,
      },
    });

    // Las participaciones de cada inversión siguen al traspaso (falla si el origen no tiene tantas).
    if (quantityOut) await this.adjustAssetQuantityTx(tx, userId, fromAssetId, quantityOut.neg());
    if (quantityIn) await this.adjustAssetQuantityTx(tx, userId, toAssetId, quantityIn);

    return { swapGroupId, outOperation: outOp, inOperation: inOp };
  });

  await this.recalcInvestmentWalletBalance(userId);
  return result;
}


/**
 * Eliminar un swap por swapGroupId
 * - Busca las operaciones swap_in y swap_out activas del grupo
 * - Si no hay, 404
 * - Si hay, hace "soft delete" (active: false) y devuelve las participaciones a como estaban
 * - Recalcula wallet de inversión
 */
async deleteSwap(userId: number, swapGroupId: string) {
  const sg = (swapGroupId ?? '').trim();
  if (!sg) throw new BadRequestException('swapGroupId is required');

  // 1) Verificamos que exista algo que borrar
  const ops = await this.prisma.investmentOperation.findMany({
    where: {
      userId,
      active: true,
      swapGroupId: sg,
      type: { in: ['swap_in', 'swap_out'] as any },
    },
    select: { id: true, assetId: true, type: true, quantity: true },
  });

  if (ops.length === 0) throw new NotFoundException('Swap not found');

  // 2) Soft delete de ambas patas y reversión de sus participaciones (la salida vuelve; la entrada se retira)
  await this.prisma.$transaction(async (tx) => {
    await tx.investmentOperation.updateMany({
      where: { userId, swapGroupId: sg, type: { in: ['swap_in', 'swap_out'] as any } },
      data: { active: false },
    });
    for (const op of ops) {
      if (!op.quantity) continue;
      const qty = new Prisma.Decimal(op.quantity.toString());
      await this.adjustAssetQuantityTx(tx, userId, op.assetId, String(op.type) === 'swap_out' ? qty : qty.neg());
    }
  });

  await this.recalcInvestmentWalletBalance(userId);
  return { swapGroupId: sg, deletedCount: ops.length };
}

  async recalcInvestmentWallet(userId: number) {
    await this.recalcInvestmentWalletBalance(userId);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // DELETE OPERATION (buy / sell)
  // Reverses all wallet and quantity effects, then soft-deletes the op.
  // ─────────────────────────────────────────────────────────────────────────
  async deleteOperation(userId: number, operationId: number) {
    // 1) Load the operation with its linked transaction
    const op = await this.prisma.investmentOperation.findFirst({
      where: { id: operationId, userId, active: true },
      include: {
        transaction: {
          select: { id: true, fromWalletId: true, toWalletId: true, amount: true },
        },
      },
    });
    if (!op) throw new NotFoundException('Operation not found');

    const type = String(op.type);
    if (type === 'swap_in' || type === 'swap_out') {
      throw new BadRequestException('Use DELETE /investments/swaps/:swapGroupId for swap operations');
    }

    await this.prisma.$transaction(async (tx) => {
      // Reverse wallet effects using the linked Transaction for wallet IDs
      if (op.transaction) {
        const { fromWalletId, toWalletId } = op.transaction;

        if (type === 'buy' || type === 'transfer_in') {
          // Original: cash(from) -= amount+fee, inv(to) += amount
          // Reverse:  cash(from) += amount+fee, inv(to) -= amount
          const totalOutflow = op.amount + (op.fee ?? 0);
          await tx.wallet.update({ where: { id: fromWalletId! }, data: { balance: { increment: totalOutflow } } });
          await tx.wallet.update({ where: { id: toWalletId! },   data: { balance: { decrement: op.amount } } });
        } else if (type === 'sell' || type === 'transfer_out') {
          // Original: inv(from) -= amount, cash(to) += amount
          // Reverse:  inv(from) += amount, cash(to) -= amount
          await tx.wallet.update({ where: { id: toWalletId! },   data: { balance: { decrement: op.amount } } });
          await tx.wallet.update({ where: { id: fromWalletId! }, data: { balance: { increment: op.amount } } });
        }

        // Soft-delete the linked general Transaction
        await tx.transaction.update({ where: { id: op.transaction.id }, data: { active: false } });
      }

      // Reverse quantity
      if (op.quantity) {
        const qty = new Prisma.Decimal(op.quantity.toString());
        const isBuy = type === 'buy' || type === 'transfer_in';
        await this.adjustAssetQuantityTx(tx, userId, op.assetId, isBuy ? qty.neg() : qty);
      }

      // Soft-delete the operation itself
      await tx.investmentOperation.update({ where: { id: operationId }, data: { active: false } });
    });

    await this.recalcInvestmentWalletBalance(userId);
    return { id: operationId, deleted: true };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // UPDATE OPERATION (buy / sell)
  // Strategy: delete old op (reverting effects) then recreate with new data.
  // ─────────────────────────────────────────────────────────────────────────
  async updateOperation(userId: number, operationId: number, dto: any) {
    // 1) Load operation to know type and linked wallet IDs
    const op = await this.prisma.investmentOperation.findFirst({
      where: { id: operationId, userId, active: true },
      include: {
        transaction: {
          select: { id: true, fromWalletId: true, toWalletId: true },
        },
      },
    });
    if (!op) throw new NotFoundException('Operation not found');

    const type = String(op.type);
    if (type === 'swap_in' || type === 'swap_out') {
      throw new BadRequestException('Use PATCH /investments/swaps/:swapGroupId for swap operations');
    }

    // 2) Re-use the same wallet the original op used, unless overridden in dto
    const isBuy = type === 'buy' || type === 'transfer_in';
    const isExternal = isBuy && (dto.isExternal ?? op.isExternal) === true;
    const originalWalletId = isBuy
      ? op.transaction?.fromWalletId
      : op.transaction?.toWalletId;

    // Antes de borrar nada: una aportación externa que pasa a ser propia necesita una cuenta de origen válida.
    if (isBuy && !isExternal) {
      const walletId = this.requireInt(dto.fromWalletId ?? originalWalletId, 'fromWalletId');
      await this.assertWalletKind(userId, walletId, 'cash');
    }

    // 3) Delete the old operation (reverses wallet effects)
    await this.deleteOperation(userId, operationId);

    const mergedDto = {
      amount:      dto.amount      ?? op.amount,
      fee:         dto.fee         ?? op.fee ?? 0,
      quantity:    dto.quantity    ?? (op.quantity ? op.quantity.toString() : undefined),
      date:        dto.date        ?? op.date.toISOString(),
      description: dto.description ?? undefined,
      ...(isBuy
        ? isExternal
          ? { isExternal: true }
          : { fromWalletId: dto.fromWalletId ?? originalWalletId }
        : { toWalletId:   dto.toWalletId   ?? originalWalletId }),
    };

    // 4) Recreate using the same asset and type
    if (isBuy) {
      return this.buyAsset(userId, op.assetId, mergedDto);
    } else {
      return this.sellAsset(userId, op.assetId, mergedDto);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // UPDATE SWAP
  // Strategy: delete the old swap group then recreate with new values.
  // ─────────────────────────────────────────────────────────────────────────
  async updateSwap(userId: number, swapGroupId: string, dto: any) {
    const sg = (swapGroupId ?? '').trim();
    if (!sg) throw new BadRequestException('swapGroupId is required');

    // Load the two legs to get asset IDs and current values
    const legs = await this.prisma.investmentOperation.findMany({
      where: { userId, swapGroupId: sg, active: true },
    });
    if (legs.length === 0) throw new NotFoundException('Swap not found');

    const outLeg = legs.find((l) => l.amount < 0 || (l.fee ?? 0) > 0) ?? legs[0];
    const inLeg  = legs.find((l) => l.id !== outLeg.id) ?? legs[1];

    if (!outLeg || !inLeg) throw new BadRequestException('Swap legs not found');

    // Delete old swap
    await this.deleteSwap(userId, sg);

    // Recreate with merged values
    const mergedDto = {
      fromAssetId:  dto.fromAssetId  ?? outLeg.assetId,
      toAssetId:    dto.toAssetId    ?? inLeg.assetId,
      amountOut:    dto.amountOut    ?? Math.abs(outLeg.amount),
      amountIn:     dto.amountIn     ?? Math.abs(inLeg.amount),
      fee:          dto.fee          ?? outLeg.fee ?? 0,
      date:         dto.date         ?? outLeg.date.toISOString(),
      description:  dto.description  ?? undefined,
      quantityOut:  dto.quantityOut  ?? (outLeg.quantity ? outLeg.quantity.toString() : undefined),
      quantityIn:   dto.quantityIn   ?? (inLeg.quantity  ? inLeg.quantity.toString()  : undefined),
    };

    return this.swapAssets(userId, mergedDto);
  }

  async listOperations(userId: number, assetId?: number, active?: boolean) {
    if (assetId !== undefined) {
      const asset = await this.prisma.investmentAsset.findFirst({
        where: { id: assetId, userId, active: true },
        select: { id: true },
      });
      if (!asset) throw new BadRequestException('Asset no encontrado');
    }

    const where: any = { userId };
    if (assetId !== undefined) where.assetId = assetId;
    if (typeof active === 'boolean') where.active = active;

    return this.prisma.investmentOperation.findMany({
      where,
      orderBy: [{ date: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        userId: true,
        assetId: true,
        type: true,
        date: true,
        amount: true,
        quantity: true,
        fee: true,
        transactionId: true,
        swapGroupId: true,
        isExternal: true,
        createdAt: true,
        updatedAt: true,
        active: true,
        asset: {
          select: {
            id: true,
            name: true,
            abbreviation: true,
            currency: true,
            description: true,
          },
        },
        transaction: {
          select: {
            description: true,
            walletId: true,
            fromWalletId: true,
            toWalletId: true,
            wallet: { select: { id: true, name: true } },
            fromWallet: { select: { id: true, name: true } },
            toWallet: { select: { id: true, name: true } },
          },
        },
      },
    });
  }
  // =============================
// Month boundaries (UTC)
// =============================

private startOfMonthUTC(y: number, m1to12: number) {
  return new Date(Date.UTC(y, m1to12 - 1, 1, 0, 0, 0, 0));
}

private nextMonthStartUTC(y: number, m1to12: number) {
  // 00:00Z del día 1 del mes siguiente
  return new Date(Date.UTC(y, m1to12, 1, 0, 0, 0, 0));
}


// =============================
// Portfolio monthly snapshots (editable) — at month start boundary
// =============================


private normalizeToMonthStartUTC(d: Date) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1, 0, 0, 0, 0));
}

private addMonthsUTC(d: Date, months: number) {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, 0, 0, 0, 0));
}

async createMonthlySnapshot(userId: number, monthStartInput: Date, isAuto: boolean) {
  const payload = await this.buildMonthlySnapshotPayload(userId, monthStartInput, isAuto);

  try {
    return await this.prisma.portfolioSnapshot.create({
      data: payload,
    });
  } catch (e: any) {
    // Prisma P2002 => unique constraint (ya existe ese mes)
    if (e?.code === 'P2002') return null;
    throw e;
  }
}

// Calcula start/end/cashflow/profit/returnPct para un mes dado, cortando la
// valoración en `periodEnd` — que para un mes ya cerrado es el día 1 del mes
// siguiente, y para "cómo va el mes actual" es simplemente "ahora mismo".
// Compartido entre el snapshot persistido (mes cerrado) y el cálculo en vivo
// del mes en curso, para no duplicar la lógica entre ambos.
private async computeSnapshotValues(userId: number, monthStart: Date, periodEnd: Date) {
  const now = new Date();
  const isClosedPeriod = periodEnd <= now;
  const asOf = isClosedPeriod ? new Date(periodEnd.getTime() - 1) : now;
  const metricsEnd = isClosedPeriod
    ? periodEnd
    : addPerformanceUtcDays(startOfPerformanceUtcDay(asOf), 1);
  const { points } = await this.getPortfolioPerformanceData(userId, asOf);
  const metrics = calculatePeriodPerformance(points, monthStart, metricsEnd);

  return { monthStart, currency: 'EUR', ...metrics };
}

private async buildMonthlySnapshotPayload(userId: number, monthStartInput: Date, isAuto: boolean) {
  const monthStart = this.normalizeToMonthStartUTC(monthStartInput);
  const periodEnd = this.addMonthsUTC(monthStart, 1);
  // costBasisAtStart y externalContributions no son columnas de PortfolioSnapshot: son datos
  // derivados que listMonthlySnapshots recalcula en cada lectura a partir de
  // la serie de rendimiento, así que no se persisten.
  const { costBasisAtStart, externalContributions, ...values } = await this.computeSnapshotValues(userId, monthStart, periodEnd);

  return {
    userId,
    ...values,
    isAuto,
    active: true,
  };
}

// Rentabilidad del mes en curso, calculada en vivo (no persistida): mismo
// cálculo que el snapshot mensual pero cortando "ahora" en vez de esperar a
// que el mes cierre. Cuando el mes cierre de verdad, el cron la sustituye
// por el snapshot final — este método nunca escribe en PortfolioSnapshot.
/**
 * Cuánto ha cambiado el valor de las inversiones desde `from` (00:00 UTC) hasta ahora SIN mover dinero de las cuentas:
 * resultado de mercado + aportaciones externas (p. ej. de la empresa). Las compras y ventas normales no cuentan: lo que
 * entra en la inversión sale de una cuenta. Lo usa el cierre de mes para volver del saldo de ahora al de fin de mes.
 */
async getNonCashChangeSince(userId: number, from: Date): Promise<number> {
  const now = new Date();
  const { points } = await this.getPortfolioPerformanceData(userId, now);
  const metricsEnd = addPerformanceUtcDays(startOfPerformanceUtcDay(now), 1);
  const metrics = calculatePeriodPerformance(points, from, metricsEnd);
  return metrics.profit + metrics.externalContributions;
}

async getCurrentMonthReturn(userId: number) {
  const now = new Date();
  const monthStart = this.normalizeToMonthStartUTC(now);
  const values = await this.computeSnapshotValues(userId, monthStart, this.addMonthsUTC(monthStart, 1));
  return { ...values, isCurrent: true };
}

async rebuildMonthlySnapshot(userId: number, monthStartInput: Date) {
  const payload = await this.buildMonthlySnapshotPayload(userId, monthStartInput, false);

  const existing = await this.prisma.portfolioSnapshot.findUnique({
    where: {
      userId_monthStart: {
        userId,
        monthStart: payload.monthStart,
      },
    },
    select: { id: true },
  });

  if (existing) {
    return this.prisma.portfolioSnapshot.update({
      where: { id: existing.id },
      data: payload,
    });
  }

  return this.prisma.portfolioSnapshot.create({
    data: payload,
  });
}

async listMonthlySnapshots(userId: number, q: { from?: string; to?: string; limit?: number }) {
  const where: any = { active: true, userId };

  if (q.from || q.to) {
    where.monthStart = {};
    if (q.from) where.monthStart.gte = new Date(q.from);
    if (q.to) where.monthStart.lt = new Date(q.to);
  }

  const rows = await this.prisma.portfolioSnapshot.findMany({
    where,
    orderBy: { monthStart: 'asc' },
    take: q.limit ?? 200, // safe default
    select: {
      monthStart: true,
      currency: true,
      startValue: true,
      endValue: true,
      cashflowNet: true,
      profit: true,
      returnPct: true,
      isAuto: true,
      createdAt: true,
    },
  });

  if (!rows.length) return rows;

  // Los campos derivados se recalculan desde la misma serie TWR. Así los
  // snapshots históricos antiguos no obligan a mutar datos para corregir la
  // lectura, mientras los nuevos/reconstruidos ya se persisten con esta regla.
  const now = new Date();
  const { points } = await this.getPortfolioPerformanceData(userId, now);
  return rows.map((row) => {
    const monthStart = this.normalizeToMonthStartUTC(row.monthStart);
    const monthEnd = this.addMonthsUTC(monthStart, 1);
    const metrics = calculatePeriodPerformance(points, monthStart, monthEnd);
    return { ...row, ...metrics };
  });
}


// =============================
// Month parsing + range (UTC)
// =============================

private parseYM(input: string, label: string): { y: number; m: number } {
  const raw = String(input ?? '').trim();
  const m = /^(\d{4})-(\d{2})$/.exec(raw);
  if (!m) throw new BadRequestException(`${label} must be YYYY-MM`);

  const y = Number(m[1]);
  const mm = Number(m[2]);

  if (!Number.isInteger(y) || y < 1900 || y > 3000) {
    throw new BadRequestException(`${label} year out of range`);
  }
  if (!Number.isInteger(mm) || mm < 1 || mm > 12) {
    throw new BadRequestException(`${label} month must be 01-12`);
  }

  return { y, m: mm };
}

/**
 * Inclusive month range between fromYM and toYM (both YYYY-MM).
 * Example: monthRange("2025-11","2026-02") => [{2025,11},{2025,12},{2026,1},{2026,2}]
 */
private monthRange(fromYM: string, toYM: string): Array<{ y: number; m: number }> {
  const from = this.parseYM(fromYM, 'fromYM');
  const to = this.parseYM(toYM, 'toYM');

  const fromIndex = from.y * 12 + (from.m - 1);
  const toIndex = to.y * 12 + (to.m - 1);

  if (toIndex < fromIndex) {
    throw new BadRequestException('toYM must be >= fromYM');
  }

  const out: Array<{ y: number; m: number }> = [];
  for (let idx = fromIndex; idx <= toIndex; idx++) {
    const y = Math.floor(idx / 12);
    const m = (idx % 12) + 1;
    out.push({ y, m });
  }

  // Optional hard cap to protect the DB from huge ranges
  if (out.length > 240) {
    throw new BadRequestException('Range too large (max 240 months)');
  }

  return out;
}


}
