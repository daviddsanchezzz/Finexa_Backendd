import { createHash } from 'node:crypto';
import { EbBalance, EbTransaction } from './enable-banking.client';

const DAY = 86_400_000;
export const MATCH_DAYS = 4;

export interface CleanMovement { key: string; type: 'income' | 'expense'; amount: number; currency: string; date: string; text: string }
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
    out.set(key, { key, type, amount: Math.round(amount * 100) / 100, currency: t.transaction_amount.currency, date: date.slice(0, 10), text });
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
