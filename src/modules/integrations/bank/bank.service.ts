import { BadGatewayException, BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { BankConfig, readBankConfig, seal, unseal } from './bank.config';
import { hasTime, likelyOwn, localDay, matchOwn, matchSums, MATCH_DAYS, OwnMovement, pairTransfers, pickBalance, readTransactions, suggestCategory, titleOf } from './bank.rules';
import { BankApiError, EnableBankingClient, Visitor } from './enable-banking.client';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CONSENT_DAYS = 180;
const FIRST_DAYS = 30; // lo que se lee la primera vez
const OVERLAP_DAYS = 10; // los bancos contabilizan con retraso
const REQUEST_MS = 15 * 60_000;
const WARN_DAYS = 7;
const MANUAL_GAP = HOUR; // sin saber quién mira cuenta como automática: muchos bancos admiten unas 4 al día
const PRESENT_GAP = 60_000; // contigo delante no hay ese tope; solo se evita leer dos veces seguidas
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
  private readonly running = new Map<number, Promise<void>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly api: EnableBankingClient,
  ) {}

  private config(): BankConfig {
    const config = readBankConfig();
    if (!config) throw new NotFoundException('La conexión con bancos no está activada.');
    return config;
  }

  /** La conexión activada y permitida para este usuario; si no, como si no existiera. */
  private async open(userId: number): Promise<BankConfig> {
    const config = this.config();
    if (!(await this.allowed(config, userId))) throw new NotFoundException('La conexión con bancos no está activada.');
    return config;
  }

  private async allowed(config: BankConfig, userId: number) {
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    return Boolean(user && config.emails.includes(user.email.trim().toLowerCase()));
  }

  private async ask<T>(job: Promise<T>): Promise<T> {
    try {
      return await job;
    } catch (error) {
      if (error instanceof BankApiError) throw new BadGatewayException(explain(error.code));
      throw error;
    }
  }

  async status(userId: number) {
    const config = readBankConfig();
    if (!config || !(await this.allowed(config, userId))) return { enabled: false, connections: [] };
    const [connections, wallets] = await Promise.all([
      this.prisma.bankConnection.findMany({ where: { userId }, include: { accounts: { orderBy: { id: 'asc' }, include: { _count: { select: { movements: true } } } } }, orderBy: { id: 'asc' } }),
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
            // Vacía y sin usar, como la cuenta en libras que abre Revolut: no hay nada que comparar.
            idle: !wallet && balance === 0 && !a._count.movements,
          };
        }),
      })),
    };
  }

  async banks(userId: number, country = 'ES') {
    if (!/^[A-Z]{2}$/.test(country)) throw new BadRequestException('País no válido.');
    const list = await this.ask(this.api.banks(await this.open(userId), country));
    return { banks: list.map((b) => ({ name: b.name, country: b.country, beta: Boolean(b.beta) })) };
  }

  /** Devuelve la dirección del banco donde das el permiso. La contraseña se escribe allí, nunca aquí. */
  async connect(userId: number, bank: string, country = 'ES') {
    const config = await this.open(userId);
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
  get appUrl() { return readBankConfig()?.appUrl ?? ''; }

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

  async setWallet(userId: number, id: number, walletId: number | null) {
    await this.open(userId);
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
    return this.status(userId);
  }

  /** Retira el permiso en el banco y borra lo guardado. Tus movimientos de Finexa se quedan igual. */
  async disconnect(userId: number, id: number) {
    const config = await this.open(userId);
    const connection = await this.prisma.bankConnection.findFirst({ where: { id, userId } });
    if (!connection) throw new NotFoundException('Ese banco no está conectado.');
    try {
      await this.api.close(config, unseal(connection.session, config.dataKey));
    } catch (error) {
      if (!(error instanceof BankApiError)) throw error;
      if (!error.expired && error.status !== 404) throw new BadGatewayException('No se ha podido retirar el permiso en el banco. Inténtalo de nuevo.');
    }
    await this.prisma.bankConnection.delete({ where: { id } });
    return this.status(userId);
  }

  /** `visitor`: lo has pedido tú y estás delante. Sin él cuenta como lectura automática. */
  async sync(userId: number, manual = false, visitor?: Visitor) {
    const config = await this.open(userId);
    let job = this.running.get(userId);
    if (!job) {
      job = this.readAll(config, userId, manual, visitor).finally(() => this.running.delete(userId));
      this.running.set(userId, job);
    }
    await job;
    return this.status(userId);
  }

  /** Lectura automática de todos los que tienen un banco conectado, y aviso si parece que falta algo. */
  async syncEveryone() {
    const rows = await this.prisma.bankConnection.findMany({ distinct: ['userId'], select: { userId: true } });
    for (const { userId } of rows) {
      try {
        await this.sync(userId);
        await this.notify(userId);
      } catch (error) {
        this.logger.warn(`Usuario ${userId}: ${error instanceof Error ? error.name : 'error'}`);
      }
    }
  }

  /** Un solo aviso por lectura, y cada movimiento se avisa una vez. Lo que ya viste en la lista no se avisa. */
  private async notify(userId: number) {
    const { proposals } = await this.proposals(userId, false);
    const prefs = await this.notifications.getPreferences(userId);
    const url = '/?bancos=1';
    const fresh = proposals.filter((p) => !p.seen);
    if (fresh.length) {
      if (prefs.bankAlerts) {
        const [first] = fresh;
        const what = { expense: 'un gasto', income: 'un ingreso', transfer: 'un traspaso' }[first.type] ?? 'un movimiento';
        const amount = new Intl.NumberFormat('es-ES', { style: 'currency', currency: first.currency }).format(first.amount);
        await this.notifications.notifyUser(
          userId,
          fresh.length === 1 ? `Puede que falte ${what}` : `Puede que falten ${fresh.length} movimientos`,
          fresh.length === 1 ? `${first.title || first.bank}, ${amount}. Revísalo y decide si lo apuntas.` : `Entre ellos, ${first.title || first.bank}, ${amount}. Revísalos y decide cuáles apuntas.`,
          'bank_missing', { url },
        );
      }
      await this.prisma.bankMovement.updateMany({ where: { id: { in: fresh.flatMap((p) => (p.also ? [p.id, p.also] : [p.id])) } }, data: { seenAt: new Date() } });
    }
    const ending = await this.prisma.bankConnection.findMany({ where: { userId, warnedAt: null, OR: [{ status: 'expired' }, { validUntil: { lt: new Date(Date.now() + WARN_DAYS * DAY) } }] } });
    for (const c of ending) {
      const over = c.status === 'expired' || c.validUntil.getTime() < Date.now();
      await this.prisma.bankConnection.update({ where: { id: c.id }, data: { warnedAt: new Date() } });
      if (prefs.bankAlerts) await this.notifications.notifyUser(userId, over ? `${c.bank} se ha desconectado` : `El permiso de ${c.bank} caduca pronto`, 'Vuelve a conectarlo para seguir viendo lo que falta por apuntar.', 'bank_expiring', { url });
    }
  }

  private async readAll(config: BankConfig, userId: number, manual: boolean, visitor?: Visitor) {
    const connections = await this.prisma.bankConnection.findMany({ where: { userId, status: 'active', validUntil: { gt: new Date() } }, include: { accounts: true } });
    for (const c of connections) {
      if (manual && c.lastTryAt && Date.now() - c.lastTryAt.getTime() < (visitor ? PRESENT_GAP : MANUAL_GAP)) continue;
      await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastTryAt: new Date() } });
      try {
        for (const a of c.accounts) {
          try {
            await this.readAccount(config, a, visitor);
          } catch (error) {
            // Este banco pide más datos de quien mira de los que tenemos: se lee como las automáticas.
            if (!visitor || !(error instanceof BankApiError) || error.code !== 'PSU_HEADER_NOT_PROVIDED') throw error;
            await this.readAccount(config, a);
          }
        }
        await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastSyncAt: new Date(), lastError: null } });
      } catch (error) {
        const code = error instanceof BankApiError ? error.code : 'INTERNAL';
        this.logger.warn(`Lectura del banco ${c.id}: ${code}`);
        await this.prisma.bankConnection.update({ where: { id: c.id }, data: { lastError: code, ...(error instanceof BankApiError && error.expired ? { status: 'expired' } : {}) } });
      }
    }
  }

  private async readAccount(config: BankConfig, account: { id: number; uid: string; currency: string; readUntil: Date | null }, visitor?: Visitor) {
    const started = new Date();
    const uid = unseal(account.uid, config.dataKey);
    const since = account.readUntil ? account.readUntil.getTime() - OVERLAP_DAYS * DAY : started.getTime() - FIRST_DAYS * DAY;
    // Lo que sigue en la lista sin hora se vuelve a pedir, por si ahora se puede saber.
    const waiting = await this.prisma.bankMovement.findMany({ where: { accountId: account.id, status: 'pending', date: { gte: new Date(started.getTime() - (FIRST_DAYS + 5) * DAY) } }, select: { id: true, key: true, date: true } });
    const timeless = waiting.filter((m) => !hasTime(m.date));
    const from = new Date(Math.min(since, ...timeless.map((m) => m.date.getTime() - DAY)));
    const moves = readTransactions(await this.api.transactions(config, uid, ymd(from), visitor)).filter((m) => m.currency === account.currency);
    const balance = pickBalance(await this.api.balances(config, uid, visitor), account.currency);
    const exact = new Map(moves.filter((m) => m.at).map((m) => [m.key, m.at!]));
    if (moves.length) this.logger.log(`Cuenta ${account.id}: ${moves.length} movimientos leídos, ${exact.size} con hora`);
    await this.prisma.$transaction([
      ...timeless.filter((m) => exact.has(m.key)).map((m) => this.prisma.bankMovement.update({ where: { id: m.id }, data: { date: exact.get(m.key)! } })),
      this.prisma.bankMovement.createMany({ data: moves.map(({ at, ...m }) => ({ ...m, accountId: account.id, date: at ?? new Date(`${m.date}T12:00:00Z`) })), skipDuplicates: true }),
      this.prisma.bankAccount.update({ where: { id: account.id }, data: { readUntil: started, ...(balance === null ? {} : { balance, balanceAt: started }) } }),
    ]);
  }

  /** Lo que ha llegado del banco y no está en Finexa, con lo que Vida te sugeriría. Solo una lista. */
  async proposals(userId: number, look = true) {
    await this.open(userId);
    const accounts = await this.prisma.bankAccount.findMany({ where: { userId }, include: { connection: { select: { bank: true } }, _count: { select: { movements: true } } } });
    const linked = accounts.filter((a) => a.walletId);
    const unlinked = accounts.filter((a) => !a.walletId && !(a.balance !== null && Number(a.balance) === 0 && !a._count.movements)).map((a) => ({ id: a.id, bank: a.connection.bank, name: a.name, last4: a.last4 }));
    if (!linked.length) return { proposals: [], dismissed: [], unlinked };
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
    // Lo que apuntaste sumado: varias compras del mismo sitio en un solo apunte.
    const taken = new Set([...kept.map((r) => r.transactionId!), ...found.values()]);
    const sums = matchSums(waiting.filter((m) => !found.has(m.id)), own.filter((o) => !taken.has(o.id)));
    for (const [id, transactionId] of sums) { found.set(id, transactionId); taken.add(transactionId); }
    const changes = [
      ...[...found].map(([id, transactionId]) => this.prisma.bankMovement.update({ where: { id }, data: { status: 'matched', transactionId } })),
      ...lost.filter((r) => !found.has(r.id)).map((r) => this.prisma.bankMovement.update({ where: { id: r.id }, data: { status: 'pending', transactionId: null } })),
    ];
    if (changes.length) await this.prisma.$transaction(changes);

    const left = waiting.filter((m) => !found.has(m.id)).sort((a, b) => b.date.getTime() - a.date.getTime() || b.id - a.id);
    const pairs = pairTransfers(left);
    const paired = new Set(left.filter((m) => pairs.has(m.id)).map((m) => m.id));
    const likely = likelyOwn(left.filter((m) => !paired.has(m.id)), own.filter((o) => !taken.has(o.id)));
    const learned = kept.map((r) => ({ type: r.type, text: r.text, categoryId: ownById.get(r.transactionId!)!.categoryId, subcategoryId: ownById.get(r.transactionId!)!.subcategoryId }));
    const seen = new Set(rows.filter((r) => r.seenAt).map((r) => r.id));
    const wallets = new Map(left.map((m) => [m.id, m.walletId]));
    const accountOf = new Map(rows.map((r) => [r.id, r.accountId]));
    if (look) {
      const unseen = left.filter((m) => !seen.has(m.id)).map((m) => m.id);
      if (unseen.length) await this.prisma.bankMovement.updateMany({ where: { id: { in: unseen } }, data: { seenAt: new Date() } });
    }
    // Las dos mitades de un traspaso se quitan juntas y se recuperan juntas.
    const removed = rows.filter((r) => r.status === 'dismissed');
    const gone = pairTransfers(removed.map(move));
    return {
      unlinked,
      dismissed: removed.filter((r) => !(r.type === 'income' && gone.has(r.id))).slice(0, 100).map((r) => ({ id: r.id, also: gone.get(r.id) ?? null, type: gone.has(r.id) ? 'transfer' : r.type, amount: Number(r.amount), currency: r.currency, date: localDay(r.date), title: titleOf(r.text) })),
      proposals: left
        // Un traspaso entre tus cuentas sale una vez, por el lado del que sale el dinero.
        .filter((m) => !(m.type === 'income' && pairs.has(m.id)))
        .map((m) => {
          const other = pairs.get(m.id);
          const hint = likely.get(m.id);
          // La pista de que ya está: qué apunte es y con qué otros movimientos del banco va.
          const already = hint ? { kind: hint.kind, with: hint.with, entries: hint.own.map((id) => { const o = ownById.get(id)!; return { id, type: o.type, amount: o.amount, date: o.date, description: o.description, categoryId: o.categoryId, walletId: o.walletId }; }) } : null;
          const base = { already, id: m.id, amount: m.amount, currency: byId.get(accountOf.get(m.id)!)!.currency, date: localDay(m.date), at: hasTime(m.date) ? m.date.toISOString() : null, title: titleOf(m.text), text: m.text, seen: seen.has(m.id), bank: byId.get(accountOf.get(m.id)!)!.connection.bank };
          if (other) return { ...base, also: other, type: 'transfer', fromWalletId: m.walletId, toWalletId: wallets.get(other) ?? null, walletId: null, categoryId: null, subcategoryId: null };
          const category = suggestCategory(m, own, learned);
          return { ...base, also: null, type: m.type, walletId: m.walletId, fromWalletId: null, toWalletId: null, categoryId: category?.categoryId ?? null, subcategoryId: category?.subcategoryId ?? null };
        }),
    };
  }

  /** Lo mismo con muchas a la vez. */
  async markMany(userId: number, ids: number[], status: 'dismissed' | 'pending') {
    await this.open(userId);
    const { count } = await this.prisma.bankMovement.updateMany({ where: { id: { in: ids }, account: { userId }, status: { in: ['pending', 'dismissed'] } }, data: { status, seenAt: new Date() } });
    return { count, status };
  }

  /** Quita o recupera una propuesta. En un traspaso, `also` es la otra mitad. */
  async mark(userId: number, id: number, status: 'dismissed' | 'pending', also?: number) {
    await this.open(userId);
    const ids = also ? [id, also] : [id];
    const { count } = await this.prisma.bankMovement.updateMany({ where: { id: { in: ids }, account: { userId }, status: { in: ['pending', 'dismissed'] } }, data: { status, seenAt: new Date() } });
    if (!count) throw new NotFoundException('Esa propuesta ya no está.');
    return { id, status };
  }

  /** Para avisar antes de conectar: ¿la aplicación del proveedor tiene también pagos activados? */
  async check(userId: number) {
    const app = await this.ask(this.api.application(await this.open(userId)));
    return { active: Boolean(app.active), payments: (app.services ?? []).includes('PIS') };
  }
}
