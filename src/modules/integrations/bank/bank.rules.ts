import { createHash } from 'node:crypto';
import { EbBalance, EbTransaction } from './enable-banking.client';

const DAY = 86_400_000;
export const MATCH_DAYS = 4;

export interface CleanMovement { key: string; type: 'income' | 'expense'; amount: number; currency: string; date: string; at: Date | null; text: string }
export interface OwnMovement {
  id: number; type: string; amount: number; date: Date; description: string | null;
  walletId: number | null; fromWalletId: number | null; toWalletId: number | null;
  categoryId: number | null; subcategoryId: number | null;
}
export interface BankMove { id: number; walletId: number | null; type: string; amount: number; date: Date; text: string }

/** Quita tarjetas, cuentas y referencias largas: para reconocer un comercio no hacen falta. */
export function cleanText(parts: (string | null | undefined)[]): string {
  return [...new Set(parts.map((p) => (p ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean))]
    .join(' · ')
    .replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,4})?\b/g, '')
    .replace(/[\dXx*]{4,}(?:[ -]?[\dXx*]{4,})+|[\dXx*]*\d[\dXx*]{6,}/g, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/^[\s·]+|[\s·]+$/g, '')
    .slice(0, 160);
}

const madridDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Madrid' });
export const localDay = (d: Date) => madridDay.format(d);
/** Sin hora del banco se guarda a las 12:00 en punto. */
export const hasTime = (d: Date) => d.getTime() % DAY !== DAY / 2;

/**
 * La banca abierta solo da el día. Los identificadores propios de Revolut (UUID de versión «a») empiezan por el segundo
 * en que se creó el movimiento. No está documentado, así que solo vale si cae en uno de los días que da el banco, con uno de margen.
 */
export function exactTime(t: EbTransaction): Date | null {
  const days = [t.transaction_date, t.booking_date, t.value_date].filter((d): d is string => Boolean(d)).map((d) => Date.parse(`${d.slice(0, 10)}T12:00:00Z`));
  for (const ref of [t.entry_reference, t.transaction_id, t.reference_number]) {
    const hex = /^([0-9a-f]{8})-?[0-9a-f]{4}-?a[0-9a-f]{3}-?[0-9a-f]{4}-?[0-9a-f]{12}(?![0-9a-f])/i.exec(ref ?? '')?.[1];
    if (!hex) continue;
    const at = new Date(parseInt(hex, 16) * 1000);
    const noon = Date.parse(`${localDay(at)}T12:00:00Z`);
    if (days.some((d) => Math.abs(d - noon) <= DAY)) return at;
  }
  return null;
}

/** Solo lo ya contabilizado: un cargo pendiente puede cambiar o desaparecer. */
export function readTransactions(list: EbTransaction[]): CleanMovement[] {
  const seen = new Map<string, number>();
  const out = new Map<string, CleanMovement>();
  for (const t of list) {
    const amount = Math.abs(Number(t.transaction_amount?.amount));
    const date = t.transaction_date || t.booking_date || t.value_date;
    if ((t.status && t.status !== 'BOOK') || !Number.isFinite(amount) || amount < 0.005 || !date || !/^\d{4}-\d{2}-\d{2}/.test(date)) continue;
    if (!['CRDT', 'DBIT'].includes(t.credit_debit_indicator)) continue;
    const type = t.credit_debit_indicator === 'CRDT' ? 'income' : 'expense';
    const text = cleanText([type === 'income' ? t.debtor?.name : t.creditor?.name, ...(t.remittance_information ?? [])]);
    const base = t.entry_reference
      ? `ref|${t.entry_reference}`
      : ['sin', t.booking_date, t.transaction_amount.amount, t.transaction_amount.currency, type, t.creditor?.name, t.debtor?.name, ...(t.remittance_information ?? [])].join('|');
    // Dos cafés iguales el mismo día son dos: sin referencia del banco, cuenta el orden.
    const n = seen.get(base) ?? 0;
    if (!t.entry_reference) seen.set(base, n + 1);
    const key = createHash('sha256').update(`${base}|${n}`).digest('hex');
    out.set(key, { key, type, amount: Math.round(amount * 100) / 100, currency: t.transaction_amount.currency, date: date.slice(0, 10), at: exactTime(t), text });
  }
  return [...out.values()];
}

/** El saldo contable, que es con el que se compara Finexa; si no viene, el que haya. */
export function pickBalance(list: EbBalance[], currency: string): number | null {
  const own = list.filter((b) => b.balance_amount?.currency === currency && Number.isFinite(Number(b.balance_amount.amount)));
  for (const type of ['CLBD', 'ITBD', 'XPCD', 'CLAV', 'ITAV']) {
    const found = own.find((b) => b.balance_type === type);
    if (found) return Number(found.balance_amount.amount);
  }
  return own.length ? Number(own[0].balance_amount.amount) : null;
}

const day = (d: Date) => Math.floor(d.getTime() / DAY);
const same = (a: number, b: number) => Math.abs(a - b) < 0.005;

/** ¿Este apunte de Finexa es ese movimiento del banco? */
function fits(b: BankMove, o: OwnMovement): boolean {
  if (b.walletId == null || !same(b.amount, o.amount) || Math.abs(day(b.date) - day(o.date)) > MATCH_DAYS) return false;
  if (o.type === 'transfer') return (b.type === 'expense' ? o.fromWalletId : o.toWalletId) === b.walletId;
  return o.type === b.type && o.walletId === b.walletId;
}

/**
 * Une cada movimiento del banco con el que ya apuntaste, para no proponerlo dos veces. Cada apunte vale una vez;
 * un traspaso, una por cada cuenta. Primero los más cercanos en fecha.
 */
export function matchOwn(bank: BankMove[], own: OwnMovement[], taken: Iterable<string> = []): Map<number, number> {
  const used = new Set(taken);
  const slot = (b: BankMove, o: OwnMovement) => `${o.id}:${b.walletId}`;
  const pairs = bank
    .flatMap((b) => own.filter((o) => fits(b, o)).map((o) => ({ b, o, gap: Math.abs(day(b.date) - day(o.date)) })))
    .sort((x, y) => x.gap - y.gap || x.b.id - y.b.id || x.o.id - y.o.id);
  const out = new Map<number, number>();
  for (const { b, o } of pairs) {
    if (out.has(b.id) || used.has(slot(b, o))) continue;
    out.set(b.id, o.id);
    used.add(slot(b, o));
  }
  return out;
}

/** Sale de una cuenta tuya y entra en otra tuya: es un traspaso, no un gasto y un ingreso. */
export function pairTransfers(bank: BankMove[]): Map<number, number> {
  const out = new Map<number, number>();
  const income = bank.filter((b) => b.type === 'income' && b.walletId != null);
  for (const b of bank.filter((x) => x.type === 'expense' && x.walletId != null)) {
    const options = income.filter((i) => !out.has(i.id) && i.walletId !== b.walletId && same(i.amount, b.amount) && Math.abs(day(i.date) - day(b.date)) <= 3);
    // Con dos candidatos no se adivina.
    if (options.length !== 1) continue;
    out.set(b.id, options[0].id);
    out.set(options[0].id, b.id);
  }
  return out;
}

/** Nombre corto para enseñar: la primera parte, sin gritar. */
export function titleOf(text: string): string {
  const first = text.split(' · ')[0].trim();
  return (first === first.toUpperCase() ? first.toLowerCase().replace(/(^|[\s.'-])\p{L}/gu, (c) => c.toUpperCase()) : first).slice(0, 80);
}

const NOISE = new Set(['compra', 'compras', 'tarjeta', 'tarj', 'pago', 'pagos', 'recibo', 'cargo', 'abono', 'bizum', 'transferencia', 'transf', 'movil', 'internet', 'para', 'desde', 'favor', 'concepto', 'adeudo', 'operacion', 'comercio', 'contactless', 'espana', 'barcelona', 'madrid']);
export function words(text: string | null): string[] {
  const plain = (text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return [...new Set(plain.split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/\d/.test(w) && !NOISE.has(w)))];
}

/**
 * Categoría según lo que ya hiciste con el mismo comercio. `learned` son movimientos del banco ya unidos a un apunte.
 * Si no hay una clara, no propone ninguna.
 */
export function suggestCategory(
  move: { type: string; text: string },
  own: Pick<OwnMovement, 'type' | 'description' | 'categoryId' | 'subcategoryId'>[],
  learned: { type: string; text: string; categoryId: number | null; subcategoryId: number | null }[] = [],
): { categoryId: number; subcategoryId: number | null } | null {
  const mine = words(move.text);
  if (!mine.length) return null;
  const set = new Set(mine);
  const votes = new Map<string, number>();
  const vote = (c: number, s: number | null, n: number) => votes.set(`${c}:${s ?? ''}`, (votes.get(`${c}:${s ?? ''}`) ?? 0) + n);
  const key = mine.join(' ');
  for (const l of learned) if (l.type === move.type && l.categoryId && words(l.text).join(' ') === key) vote(l.categoryId, l.subcategoryId, 3);
  for (const o of own) {
    if (o.type !== move.type || !o.categoryId) continue;
    const theirs = words(o.description);
    if (theirs.length && theirs.every((w) => set.has(w))) vote(o.categoryId, o.subcategoryId, 1);
  }
  const ranked = [...votes].sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((n, v) => n + v[1], 0);
  if (!ranked.length || ranked[0][1] / total < 0.6) return null;
  const [c, s] = ranked[0][0].split(':');
  return { categoryId: Number(c), subcategoryId: s ? Number(s) : null };
}

const cents = (n: number) => Math.round(n * 100);
const merchant = (text: string) => words(titleOf(text)).join(' ') || titleOf(text).toLowerCase();

/** Grupos de 2 a `max` elementos que suman exactamente `target` céntimos. Pocos candidatos: se recorta para no probar miles. */
function subsets<T>(items: T[], value: (x: T) => number, target: number, max: number): T[][] {
  const list = items.filter((x) => value(x) > 0 && value(x) < target).slice(0, 14);
  const out: T[][] = [];
  const walk = (from: number, left: number, picked: T[]) => {
    if (left === 0 && picked.length > 1) { out.push(picked); return; }
    if (left <= 0 || picked.length === max) return;
    for (let i = from; i < list.length; i++) walk(i + 1, left - value(list[i]), [...picked, list[i]]);
  };
  walk(0, target, []);
  return out;
}
const spread = (dates: Date[]) => Math.max(...dates.map(day)) - Math.min(...dates.map(day));

/**
 * Varias compras en el mismo sitio apuntadas juntas: 4,77 + 0,25 en el súper y un solo apunte de 5,02.
 * Solo con el mismo comercio y suma exacta; si hay más de una combinación posible, no se adivina.
 */
export function matchSums(bank: BankMove[], own: OwnMovement[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const o of own) {
    if (o.type === 'transfer') continue;
    const near = bank.filter((b) => !out.has(b.id) && b.walletId != null && b.walletId === o.walletId && b.type === o.type && Math.abs(day(b.date) - day(o.date)) <= MATCH_DAYS);
    const shops = new Map<string, BankMove[]>();
    for (const b of near) shops.set(merchant(b.text), [...(shops.get(merchant(b.text)) ?? []), b]);
    const found = [...shops].filter(([name]) => name).flatMap(([, list]) => subsets(list, (b) => cents(b.amount), cents(o.amount), 4));
    if (found.length === 1) for (const b of found[0]) out.set(b.id, o.id);
  }
  return out;
}

export type LikelyKind = 'late' | 'wallet' | 'sum' | 'split' | 'net' | 'close';
export interface Likely { kind: LikelyKind; with: number[]; own: number[] }

/**
 * Lo que seguramente ya está apuntado de otra forma. Es una pista para enseñar, no una unión: la persona lo confirma.
 * Cada apunte y cada movimiento sirven para una sola pista, empezando por las más seguras.
 */
export function likelyOwn(bank: BankMove[], own: OwnMovement[]): Map<number, Likely> {
  type Option = { kind: LikelyKind; bank: BankMove[]; own: OwnMovement[]; gap: number };
  const options: Option[] = [];
  const gap = (b: BankMove, o: OwnMovement) => Math.abs(day(b.date) - day(o.date));
  const moves = bank.filter((b) => b.walletId != null);
  for (const b of moves) {
    for (const o of own) {
      const d = gap(b, o);
      if (same(b.amount, o.amount)) {
        const here = o.type === 'transfer' ? (b.type === 'expense' ? o.fromWalletId : o.toWalletId) === b.walletId : o.type === b.type && o.walletId === b.walletId;
        if (here && d <= 12) options.push({ kind: 'late', bank: [b], own: [o], gap: d });
        else if (!here && o.type === b.type && d <= MATCH_DAYS) options.push({ kind: 'wallet', bank: [b], own: [o], gap: d });
      } else if (o.type === b.type && o.walletId === b.walletId && Number.isInteger(o.amount) && Math.abs(o.amount - b.amount) < 1 && b.amount >= 5 && d <= 2) {
        // Apuntado redondeando: 23,40 como 24 o como 23.
        options.push({ kind: 'close', bank: [b], own: [o], gap: d });
      }
    }
    // Una compra repartida en varios apuntes, por ejemplo en dos categorías.
    const parts = own.filter((o) => o.type === b.type && o.walletId === b.walletId && gap(b, o) <= 3);
    for (const set of subsets(parts, (o) => cents(o.amount), cents(b.amount), 3)) if (spread(set.map((o) => o.date)) <= 1) options.push({ kind: 'split', bank: [b], own: set, gap: Math.max(...set.map((o) => gap(b, o))) });
  }
  for (const o of own) {
    if (o.type === 'transfer') continue;
    const near = moves.filter((b) => b.walletId === o.walletId && gap(b, o) <= MATCH_DAYS);
    for (const set of subsets(near.filter((b) => b.type === o.type), (b) => cents(b.amount), cents(o.amount), 3)) if (spread(set.map((b) => b.date)) <= 2) options.push({ kind: 'sum', bank: set, own: [o], gap: Math.max(...set.map((b) => gap(b, o))) });
    // Pagaste tú, te devolvieron una parte y apuntaste solo lo tuyo.
    if (o.type !== 'expense') continue;
    const back = near.filter((b) => b.type === 'income');
    for (const b of near.filter((x) => x.type === 'expense' && x.amount > o.amount)) {
      const rest = cents(b.amount) - cents(o.amount);
      const after = back.filter((i) => day(i.date) >= day(b.date));
      const sets = [...after.filter((i) => cents(i.amount) === rest).map((i) => [i]), ...subsets(after, (i) => cents(i.amount), rest, 2)];
      for (const set of sets) options.push({ kind: 'net', bank: [b, ...set], own: [o], gap: Math.max(...set.map((i) => gap(i, o))) });
    }
  }
  const rank: LikelyKind[] = ['late', 'wallet', 'sum', 'net', 'split', 'close'];
  options.sort((x, y) => rank.indexOf(x.kind) - rank.indexOf(y.kind) || x.bank.length + x.own.length - y.bank.length - y.own.length || x.gap - y.gap || x.bank[0].id - y.bank[0].id);
  const out = new Map<number, Likely>();
  const usedOwn = new Set<number>();
  for (const x of options) {
    if (x.bank.some((b) => out.has(b.id)) || x.own.some((o) => usedOwn.has(o.id))) continue;
    for (const o of x.own) usedOwn.add(o.id);
    for (const b of x.bank) out.set(b.id, { kind: x.kind, with: x.bank.filter((y) => y.id !== b.id).map((y) => y.id), own: x.own.map((o) => o.id) });
  }
  return out;
}
