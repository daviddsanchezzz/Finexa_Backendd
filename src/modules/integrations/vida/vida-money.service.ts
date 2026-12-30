import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { InvestmentsService } from '../../investments/investments.service';
import { MonthDataService } from '../../monthData/month-data.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { VidaIntegrationService } from './vida-integration.service';
import { VidaMovementDto } from './vida-money.dto';
import { round2 } from './vida-integration.utils';

const num = (v: unknown): number | null => (v == null ? null : round2(Number(v)));

/**
 * Lo que miVida necesita para dibujar el historial y para apuntar, corregir o borrar movimientos normales.
 * Los saldos los mueve TransactionsService, igual que en la app. Fuera de aquí quedan las inversiones,
 * las series recurrentes y los movimientos en otra moneda: esos se cambian en Finexa.
 */
@Injectable()
export class VidaMoneyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vida: VidaIntegrationService,
    private readonly investments: InvestmentsService,
    private readonly monthData: MonthDataService,
    private readonly transactions: TransactionsService,
  ) {}

  /** Cierres de mes, resultado de las inversiones de cada mes y evolución de la cartera (un punto por semana y el último). */
  async history() {
    const userId = await this.vida.resolveUserId();
    const [closes, timeline, snapshots] = await Promise.all([
      this.monthData.findAll(userId),
      this.investments.getPortfolioTimeline(userId, null),
      this.investments.listMonthlySnapshots(userId, {}),
    ]);
    const points = timeline.points;
    return {
      closes: closes.map((c) => ({
        month: `${c.year}-${String(c.month + 1).padStart(2, '0')}`,
        income: num(c.income),
        expenses: num(c.expense),
        worth: num(c.finalBalance),
      })),
      // Los mismos cierres que usa la app para «Rentabilidad» y para calcular el patrimonio de un mes sin saldo guardado.
      results: snapshots.map((x: any) => ({
        month: new Date(x.monthStart).toISOString().slice(0, 7),
        profit: num(x.profit),
        external: num(x.externalContributions),
      })),
      portfolio: points
        .filter((_, i) => (points.length - 1 - i) % 7 === 0)
        .map((p) => ({ day: p.date, value: num(p.totalCurrentValue), put: num(p.netContributions) })),
    };
  }

  /** Cuentas y categorías con las que se puede apuntar. */
  async catalog() {
    const userId = await this.vida.resolveUserId();
    const [user, wallets, categories] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId }, select: { currency: true } }),
      this.prisma.wallet.findMany({
        where: { userId, active: true },
        select: { id: true, name: true, emoji: true, kind: true, currency: true },
        orderBy: [{ position: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.category.findMany({
        where: { OR: [{ userId }, { userId: null }], active: true },
        select: {
          id: true, name: true, type: true, emoji: true,
          subcategories: { where: { active: true }, select: { id: true, name: true, emoji: true, tripId: true }, orderBy: [{ position: 'asc' }, { name: 'asc' }] },
        },
        orderBy: [{ position: 'asc' }, { name: 'asc' }],
      }),
    ]);
    const base = user?.currency ?? 'EUR';
    return {
      wallets: wallets.map((w) => ({ id: w.id, name: w.name, emoji: w.emoji, kind: String(w.kind), usable: String(w.kind) !== 'investment' && w.currency === base })),
      categories: categories.map(({ subcategories, ...c }) => ({ ...c, subs: subcategories.map(({ tripId, ...sub }) => ({ ...sub, trip: tripId != null })) })),
    };
  }

  /** Todo lo que se enlaza tiene que ser de este usuario y del tipo correcto. */
  private async checked(userId: number, dto: VidaMovementDto) {
    const transfer = dto.type === 'transfer';
    const ids = transfer ? [dto.fromWalletId, dto.toWalletId] : [dto.walletId];
    if (ids.some((id) => !id)) throw new BadRequestException('Elige la cuenta.');
    if (transfer && dto.fromWalletId === dto.toWalletId) throw new BadRequestException('Elige dos cuentas distintas.');
    if (new Date(dto.date).getTime() > Date.now() + 86_400_000) throw new BadRequestException('La fecha no puede ser futura.');

    const { wallets } = await this.catalog();
    for (const id of ids) {
      const wallet = wallets.find((w) => w.id === id);
      if (!wallet) throw new BadRequestException('Esa cuenta no existe.');
      if (!wallet.usable) throw new BadRequestException('Las inversiones y las cuentas en otra moneda se apuntan en Finexa.');
    }
    if (!transfer) {
      const category = await this.prisma.category.findFirst({
        where: { id: dto.categoryId ?? 0, type: dto.type, active: true, OR: [{ userId }, { userId: null }] },
        select: { subcategories: { select: { id: true } } },
      });
      if (!category) throw new BadRequestException('Elige una categoría válida.');
      if (dto.subcategoryId && !category.subcategories.some((s) => s.id === dto.subcategoryId)) throw new BadRequestException('Esa subcategoría no es de esa categoría.');
    }
    return {
      type: dto.type,
      amount: dto.amount,
      date: new Date(dto.date),
      description: dto.description?.trim() ?? '',
      walletId: transfer ? null : dto.walletId,
      fromWalletId: transfer ? dto.fromWalletId : null,
      toWalletId: transfer ? dto.toWalletId : null,
      categoryId: transfer ? null : dto.categoryId,
      subcategoryId: transfer ? null : (dto.subcategoryId ?? null),
      ...(!transfer && dto.tripExpenseCategory ? { tripExpenseCategory: dto.tripExpenseCategory } : {}),
    };
  }

  private async editable(userId: number, id: number) {
    const tx = await this.prisma.transaction.findFirst({
      where: { id, userId, active: true, isRecurring: false },
      select: { id: true, investmentAssetId: true, source: true, baseAmount: true, investmentOperation: { select: { id: true } } },
    });
    if (!tx) throw new NotFoundException('Ese movimiento ya no existe.');
    if (tx.investmentAssetId || tx.investmentOperation || tx.source === 'investment') throw new BadRequestException('Los movimientos de inversión se cambian en Finexa.');
    if (tx.baseAmount != null) throw new BadRequestException('Este movimiento está en otra moneda: cámbialo en Finexa.');
  }

  async create(dto: VidaMovementDto) {
    const userId = await this.vida.resolveUserId();
    const data = await this.checked(userId, dto);
    const tx = await this.transactions.create(userId, data as any);
    return { id: (tx as any).id };
  }

  async update(id: number, dto: VidaMovementDto) {
    const userId = await this.vida.resolveUserId();
    await this.editable(userId, id);
    const data = await this.checked(userId, dto);
    await this.transactions.update(userId, id, data as any);
    return { id };
  }

  async remove(id: number) {
    const userId = await this.vida.resolveUserId();
    await this.editable(userId, id);
    await this.transactions.remove(userId, id);
    return { id, removed: true };
  }
}
