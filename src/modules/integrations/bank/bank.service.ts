import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { VidaIntegrationService } from '../vida/vida-integration.service';
import { BankConfig, readBankConfig, seal, unseal } from './bank.config';
import { matchOwn, MATCH_DAYS, OwnMovement, pairTransfers, pickBalance, readTransactions, suggestCategory } from './bank.rules';
import { BankApiError, EnableBankingClient } from './enable-banking.client';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CONSENT_DAYS = 180;
const FIRST_DAYS = 30; // lo que se lee la primera vez
const OVERLAP_DAYS = 10; // los bancos contabilizan con retraso
const REQUEST_MS = 15 * 60_000;
const MANUAL_GAP = HOUR; // muchos bancos admiten unas 4 lecturas al día
const hash = (v: string) => createHash('sha256').update(v).digest('hex');
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown) => (v == null ? null : Math.round(Number(v) * 100) / 100);

const MESSAGES: Record<string, string> = {
  EXPIRED_SESSION: 'El permiso ha caducado. Vuelve a conectar el banco.',
  CLOSED_SESSION: 'El permiso está cerrado. Vuelve a conectar el banco.',
  REVOKED_SESSION: 'Retiraste el permiso en tu banco. Vuelve a conectarlo.',
  ASPSP_RATE_LIMIT_EXCEEDED: 'Tu banco no deja leer más por hoy. Se intentará más tarde.',
  UNREACHABLE: 'No se ha podido hablar con el servicio de bancos.',
  PSU_CANCELLED: 'No se ha dado el permiso.',
};
const explain = (code: string) => MESSAGES[code] ?? 'Tu banco no ha respondido bien. Se intentará más tarde.';

/**
 * Lee tus bancos y PROPONE. Este servicio no crea, cambia ni borra movimientos de Finexa, ni toca saldos:
 * de las tablas de Finexa solo lee, y solo escribe en las suyas (Bank*).
 */
@Injectable()
export class BankService {
  private readonly logger = new Logger(BankService.name);
  private running: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly vida: VidaIntegrationService,
    private readonly api: EnableBankingClient,
  ) {}

  private config(): BankConfig {
    const config = readBankConfig();
    if (!config) throw new NotFoundException('La conexión con bancos no está activada.');
    return config;
  }

  private async ask<T>(job: Promise<T>): Promise<T> {
    try {
      return await job;
    } catch (error) {
      if (error instanceof BankApiError) throw new BadGatewayException(explain(error.code));
      throw error;
    }
  }

  async status() {
    if (!readBankConfig()) return { enabled: false, connections: [] };
    const userId = await this.vida.resolveUserId();
    const [connections, wallets] = await Promise.all([
      this.prisma.bankConnection.findMany({ where: { userId }, include: { accounts: { orderBy: { id: 'asc' } } }, orderBy: { id: 'asc' } }),
      this.prisma.wallet.findMany({ where: { userId, active: true }, select: { id: true, name: true, balance: true } }),
    ]);
    const byId = new Map(wallets.map((w) => [w.id, w]));
    return {
      enabled: true,
      connections: connections.map((c) => ({
        id: c.id, bank: c.bank, status: c.validUntil.getTime() < Date.now() ? 'expired' : c.status, validUntil: c.validUntil, syncedAt: c.lastSyncAt,
        error: c.lastError ? explain(c.lastError) : null,
        accounts: c.accounts.map((a) => {
          const wallet = a.walletId ? byId.get(a.walletId) : undefined;
          const balance = num(a.balance);
          return {
            id: a.id, name: a.name, last4: a.last4, currency: a.currency, balance, balanceAt: a.balanceAt,
            wallet: wallet ? { id: wallet.id, name: wallet.name, balance: num(wallet.balance) } : null,
            // Positivo: en el banco hay más de lo que dice Finexa.
            difference: wallet && balance !== null ? num(balance - wallet.balance) : null,
          };
        }),
      })),
    };
  }

  async banks(country = 'ES') {
    if (!/^[A-Z]{2}$/.test(country)) throw new BadRequestException('País no válido.');
    const list = await this.ask(this.api.banks(this.config(), country));
    return { banks: list.map((b) => ({ name: b.name, country: b.country, beta: Boolean(b.beta) })) };
  }

  /** Devuelve la dirección del banco donde das el permiso. La contraseña se escribe allí, nunca aquí. */
  async connect(bank: string, country = 'ES') {
    const config = this.config();
    const userId = await this.vida.resolveUserId();
    const found = (await this.ask(this.api.banks(config, country))).find((b) => b.name === bank);
    if (!found) throw new BadRequestException('Ese banco no está disponible.');
    const longest = found.maximum_consent_validity ? found.maximum_consent_validity * 1000 : CONSENT_DAYS * DAY;
    // Un minuto menos: el límite del banco es exacto.
    const validUntil = new Date(Date.now() + Math.min(CONSENT_DAYS * DAY, longest) - 60_000);
    const state = randomBytes(32).toString('base64url');
    await this.prisma.bankRequest.deleteMany({ where: { OR: [{ expiresAt: { lt: new Date() } }, { userId, bank, country }] } });
    await this.prisma.bankRequest.create({ data: { userId, stateHash: hash(state), bank, country, validUntil, expiresAt: new Date(Date.now() + REQUEST_MS) } });
    const { url } = await this.ask(this.api.start(config, { bank, country, state, validUntil }));
    if (!/^https:\/\//.test(url ?? '')) throw new BadGatewayException('El servicio de bancos no ha dado una dirección válida.');
    return { url };
  }

  /** Vuelta del banco. La petición vale una sola vez y caduca a los 15 minutos. */
  async finish(state?: string, code?: string): Promise<boolean> {
    const config = this.config();
    if (!state || state.length > 200) return false;
    const stateHash = hash(state);
    const request = await this.prisma.bankRequest.findUnique({ where: { stateHash } });
    if (!request) return false;
    const { count } = await this.prisma.bankRequest.deleteMany({ where: { stateHash } });
    if (!count || request.expiresAt.getTime() < Date.now() || !code || code.length > 2000) return false;

    let session: Awaited<ReturnType<EnableBankingClient['finish']>>;
    try {
      session = await this.api.finish(config, code);
    } catch (error) {
      this.logger.warn(`No se pudo terminar la conexión: ${error instanceof BankApiError ? error.code : 'error'}`);
      return false;
    }
    const given = new Date(session.access?.valid_until ?? '');
    const accounts = (session.accounts ?? []).filter((a) => a.uid && a.identification_hash);
    const { userId } = request;
    const old = await this.prisma.$transaction(async (db) => {
      const connection = await db.bankConnection.create({
        data: { userId, bank: request.bank, country: request.country, session: seal(session.session_id, config.dataKey), validUntil: Number.isNaN(given.getTime()) ? request.validUntil : given },
      });
      for (const a of accounts) {
        const data = {
          connectionId: connection.id, uid: seal(a.uid, config.dataKey), name: (a.name || a.product || 'Cuenta').slice(0, 80),
          last4: (a.account_id?.iban ?? '').replace(/\s/g, '').slice(-4), currency: a.currency || 'EUR',
        };
        // Al renovar, la cuenta conserva sus propuestas y la cuenta de Finexa que elegiste.
        await db.bankAccount.upsert({ where: { userId_hash: { userId, hash: a.identification_hash } }, create: { userId, hash: a.identification_hash, ...data }, update: data });
      }
      const empty = await db.bankConnection.findMany({ where: { userId, bank: request.bank, country: request.country, id: { not: connection.id }, accounts: { none: {} } } });
      await db.bankConnection.deleteMany({ where: { id: { in: empty.map((c) => c.id) } } });
      return empty;
    });
    for (const c of old) await this.api.close(config, unseal(c.session, config.dataKey)).catch(() => undefined);
    return true;
  }

  async setWallet(id: number, walletId: number | null) {
    this.config();
    const userId = await this.vida.resolveUserId();
    const account = await this.prisma.bankAccount.findFirst({ where: { id, userId } });
    if (!account) throw new NotFoundException('Esa cuenta del banco no existe.');
    if (walletId) {
      const wallet = await this.prisma.wallet.findFirst({ where: { id: walletId, userId, active: true }, select: { kind: true, currency: true } });
      if (!wallet || String(wallet.kind) === 'investment') throw new BadRequestException('Elige una cuenta de Finexa que no sea de inversión.');
      if (wallet.currency !== account.currency) throw new BadRequestException('Las dos cuentas tienen que estar en la misma moneda.');
      const other = await this.prisma.bankAccount.findFirst({ where: { userId, walletId, id: { not: id } }, select: { id: true } });
      if (other) throw new ConflictException('Esa cuenta de Finexa ya está unida a otra del banco.');
    }
    await this.prisma.$transaction([
      this.prisma.bankAccount.update({ where: { id }, data: { walletId } }),
      // Con otra cuenta, lo unido antes ya no vale.
      this.prisma.bankMovement.updateMany({ where: { accountId: id, status: 'matched' }, data: { status: 'pending', transactionId: null } }),
    ]);
    return this.status();
  }

  /** Retira el permiso en el banco y borra lo guardado. Tus movimientos de Finexa se quedan igual. */
  async disconnect(id: number) {
    const config = this.config();
    const userId = await this.vida.resolveUserId();
    const connection = await this.prisma.bankConnection.findFirst({ where: { id, userId } });
    if (!connection) throw new NotFoundException('Ese banco no está conectado.');
    try {
      await this.api.close(config, unseal(connection.session, config.dataKey));
    } catch (error) {
      if (!(error instanceof BankApiError)) throw error;
      if (!error.expired && error.status !== 404) throw new BadGatewayException('No se ha podido retirar el permiso en el banco. Inténtalo de nuevo.');
    }
    await this.prisma.bankConnection.delete({ where: { id } });
    return this.status();
  }

  async sync(manual = false) {
    this.config();
    const userId = await this.vida.resolveUserId();
    this.running ??= this.readAll(userId, manual).finally(() => { this.running = null; });
    await this.running;
    return this.status();
  }

  private async readAll(userId: number, manual: boolean) {
    const config = this.config();
    const connections = await this.prisma.bankConnection.findMany({ where: { userId, status: 'active', validUntil: { gt: new Date() } }, include: { accounts: true } });
    for (const c of connections) {
      if (manual && c.lastTryAt && Date.now() - c.lastTryAt.getTime() < MANUAL_GAP) continue;
      await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastTryAt: new Date() } });
      try {
        for (const a of c.accounts) await this.readAccount(config, a);
        await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastSyncAt: new Date(), lastError: null } });
      } catch (error) {
        const code = error instanceof BankApiError ? error.code : 'INTERNAL';
        this.logger.warn(`Lectura del banco ${c.id}: ${code}`);
        await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastError: code, ...(error instanceof BankApiError && error.expired ? { status: 'expired' } : {}) } });
      }
    }
  }

  private async readAccount(config: BankConfig, account: { id: number; uid: string; currency: string; readUntil: Date | null }) {
    const started = new Date();
    const uid = unseal(account.uid, config.dataKey);
    const from = account.readUntil ? new Date(account.readUntil.getTime() - OVERLAP_DAYS * DAY) : new Date(started.getTime() - FIRST_DAYS * DAY);
    const moves = readTransactions(await this.api.transactions(config, uid, ymd(from))).filter((m) => m.currency === account.currency);
    const balance = pickBalance(await this.api.balances(config, uid), account.currency);
    await this.prisma.$transaction([
      this.prisma.bankMovement.createMany({ data: moves.map((m) => ({ ...m, accountId: account.id, date: new Date(`${m.date}T12:00:00Z`) })), skipDuplicates: true }),
      this.prisma.bankAccount.update({ where: { id: account.id }, data: { readUntil: started, ...(balance === null ? {} : { balance, balanceAt: started }) } }),
    ]);
  }

  /** Lo que ha llegado del banco y no está en Finexa, con lo que Vida te sugeriría. Solo una lista. */
  async proposals() {
    this.config();
    const userId = await this.vida.resolveUserId();
    const accounts = await this.prisma.bankAccount.findMany({ where: { userId }, include: { connection: { select: { bank: true } } } });
    const linked = accounts.filter((a) => a.walletId);
    const unlinked = accounts.filter((a) => !a.walletId).map((a) => ({ id: a.id, bank: a.connection.bank, name: a.name, last4: a.last4 }));
    if (!linked.length) return { proposals: [], unlinked };
    const byId = new Map(linked.map((a) => [a.id, a]));
    const rows = await this.prisma.bankMovement.findMany({ where: { accountId: { in: linked.map((a) => a.id) } }, orderBy: [{ date: 'desc' }, { id: 'desc' }], take: 2000 });
    const open = rows.filter((r) => r.status === 'pending');
    const oldest = Math.min(Date.now() - 365 * DAY, ...rows.map((r) => r.date.getTime() - (MATCH_DAYS + 1) * DAY));
    const own: OwnMovement[] = (await this.prisma.transaction.findMany({
      where: { userId, active: true, isRecurring: false, type: { in: ['income', 'expense', 'transfer'] }, date: { gte: new Date(oldest) } },
      select: { id: true, type: true, amount: true, accountAmount: true, date: true, description: true, walletId: true, fromWalletId: true, toWalletId: true, categoryId: true, subcategoryId: true },
      orderBy: { date: 'desc' },
    })).map(({ accountAmount, ...t }) => ({ ...t, amount: accountAmount == null ? t.amount : Number(accountAmount) }));
    const ownById = new Map(own.map((o) => [o.id, o]));

    // Si borraste el apunte con el que coincidía, vuelve a la lista.
    const lost = rows.filter((r) => r.status === 'matched' && !ownById.has(r.transactionId ?? 0));
    const kept = rows.filter((r) => r.status === 'matched' && ownById.has(r.transactionId ?? 0));
    const move = (r: (typeof rows)[number]) => ({ id: r.id, walletId: byId.get(r.accountId)?.walletId ?? null, type: r.type, amount: Number(r.amount), date: r.date, text: r.text });
    const waiting = [...open, ...lost].map(move);
    const found = matchOwn(waiting, own, kept.map((r) => `${r.transactionId}:${byId.get(r.accountId)?.walletId}`));
    const changes = [
      ...[...found].map(([id, transactionId]) => this.prisma.bankMovement.update({ where: { id }, data: { status: 'matched', transactionId } })),
      ...lost.filter((r) => !found.has(r.id)).map((r) => this.prisma.bankMovement.update({ where: { id: r.id }, data: { status: 'pending', transactionId: null } })),
    ];
    if (changes.length) await this.prisma.$transaction(changes);

    const left = waiting.filter((m) => !found.has(m.id)).sort((a, b) => b.date.getTime() - a.date.getTime() || b.id - a.id);
    const pairs = pairTransfers(left);
    const learned = kept.map((r) => ({ type: r.type, text: r.text, categoryId: ownById.get(r.transactionId!)!.categoryId, subcategoryId: ownById.get(r.transactionId!)!.subcategoryId }));
    const wallets = new Map(left.map((m) => [m.id, m.walletId]));
    const accountOf = new Map(rows.map((r) => [r.id, r.accountId]));
    return {
      unlinked,
      proposals: left
        // Un traspaso entre tus cuentas sale una vez, por el lado del que sale el dinero.
        .filter((m) => !(m.type === 'income' && pairs.has(m.id)))
        .map((m) => {
          const other = pairs.get(m.id);
          const base = { id: m.id, amount: m.amount, date: ymd(m.date), text: m.text, bank: byId.get(accountOf.get(m.id)!)!.connection.bank };
          if (other) return { ...base, also: other, type: 'transfer', fromWalletId: m.walletId, toWalletId: wallets.get(other) ?? null, walletId: null, categoryId: null, subcategoryId: null };
          const category = suggestCategory(m, own, learned);
          return { ...base, also: null, type: m.type, walletId: m.walletId, fromWalletId: null, toWalletId: null, categoryId: category?.categoryId ?? null, subcategoryId: category?.subcategoryId ?? null };
        }),
    };
  }

  async mark(id: number, status: 'dismissed' | 'pending') {
    this.config();
    const userId = await this.vida.resolveUserId();
    const { count } = await this.prisma.bankMovement.updateMany({ where: { id, account: { userId }, status: { in: ['pending', 'dismissed'] } }, data: { status } });
    if (!count) throw new NotFoundException('Esa propuesta ya no está.');
    return { id, status };
  }

  /** Para avisar antes de conectar: ¿la aplicación del proveedor tiene también pagos activados? */
  async check() {
    const app = await this.ask(this.api.application(this.config()));
    return { active: Boolean(app.active), payments: (app.services ?? []).includes('PIS') };
  }
}
