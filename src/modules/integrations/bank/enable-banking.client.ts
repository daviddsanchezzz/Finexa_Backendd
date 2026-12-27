import { Injectable } from '@nestjs/common';
import { sign } from 'node:crypto';
import { isIP } from 'node:net';
import { BankConfig } from './bank.config';

const API = 'https://api.enablebanking.com';
const TIMEOUT_MS = 25_000;
const MAX_PAGES = 20;

/** Lo único que Finexa sabe pedir. No hay pagos: cualquier otra ruta se rechaza antes de salir. */
const ALLOWED: [string, RegExp][] = [
  ['GET', /^\/application$/],
  ['GET', /^\/aspsps\?country=[A-Z]{2}$/],
  ['POST', /^\/auth$/],
  ['POST', /^\/sessions$/],
  ['DELETE', /^\/sessions\/[\w-]+$/],
  ['GET', /^\/accounts\/[\w-]+\/balances$/],
  ['GET', /^\/accounts\/[\w-]+\/transactions\?[\w=&%.+-]*$/],
];

/** Quien está mirando la pantalla ahora mismo. Solo se manda si la lectura la has pedido tú: así el banco no la cuenta en su tope diario. */
export interface Visitor { ip: string; agent: string }
/** Una IP de verdad y un navegador en texto normal, o nada: a medias, el banco lo rechaza. */
export function visitorFrom(ip: unknown, agent: unknown): Visitor | undefined {
  const address = String(ip ?? '').split(',')[0].trim().replace(/^::ffff:(?=\d+\.)/, '');
  const browser = String(agent ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, 300);
  return isIP(address) && browser ? { ip: address, agent: browser } : undefined;
}

export class BankApiError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
  /** El permiso ya no vale: hay que volver a darlo en el banco. */
  get expired() { return ['EXPIRED_SESSION', 'CLOSED_SESSION', 'REVOKED_SESSION'].includes(this.code); }
  get limited() { return this.status === 429; }
}

export interface EbAccount {
  uid: string;
  identification_hash: string;
  account_id?: { iban?: string } | null;
  name?: string | null;
  product?: string | null;
  currency?: string | null;
}
export interface EbTransaction {
  entry_reference?: string | null;
  transaction_id?: string | null;
  reference_number?: string | null;
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator: string;
  status?: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
  remittance_information?: string[] | null;
}
export interface EbBalance { balance_type: string; balance_amount: { amount: string; currency: string } }

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

@Injectable()
export class EnableBankingClient {
  /** Token corto que identifica a la aplicación, firmado aquí con la clave privada. */
  token(config: BankConfig, now = Date.now()): string {
    const iat = Math.floor(now / 1000);
    const head = `${b64({ typ: 'JWT', alg: 'RS256', kid: config.appId })}.${b64({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat, exp: iat + 300 })}`;
    return `${head}.${sign('RSA-SHA256', Buffer.from(head), config.privateKey).toString('base64url')}`;
  }

  async call<T>(config: BankConfig, method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, visitor?: Visitor): Promise<T> {
    if (!ALLOWED.some(([m, route]) => m === method && route.test(path))) throw new BankApiError('FORBIDDEN_OPERATION', 0);
    let response: Response;
    try {
      response = await fetch(API + path, {
        method,
        headers: { Authorization: `Bearer ${this.token(config)}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(visitor ? { 'Psu-Ip-Address': visitor.ip, 'Psu-User-Agent': visitor.agent } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new BankApiError('UNREACHABLE', 0);
    }
    const data: any = await response.json().catch(() => null);
    // Solo se guarda el código: el mensaje del banco podría llevar datos de la cuenta.
    if (!response.ok) throw new BankApiError(/^[A-Z_]{3,60}$/.test(data?.error) ? data.error : 'BANK_ERROR', response.status);
    return data as T;
  }

  application(config: BankConfig) { return this.call<{ active?: boolean; services?: string[] }>(config, 'GET', '/application'); }

  async banks(config: BankConfig, country: string) {
    const r = await this.call<{ aspsps: { name: string; country: string; maximum_consent_validity?: number; psu_types?: string[]; beta?: boolean }[] }>(config, 'GET', `/aspsps?country=${country}`);
    return (r.aspsps ?? []).filter((b) => !b.psu_types?.length || b.psu_types.includes('personal'));
  }

  start(config: BankConfig, input: { bank: string; country: string; state: string; validUntil: Date }) {
    return this.call<{ url: string }>(config, 'POST', '/auth', {
      access: { valid_until: input.validUntil.toISOString(), balances: true, transactions: true },
      aspsp: { name: input.bank, country: input.country },
      state: input.state,
      redirect_url: config.redirectUrl,
      psu_type: 'personal',
      language: 'es',
    });
  }

  finish(config: BankConfig, code: string) {
    return this.call<{ session_id: string; accounts: EbAccount[]; access?: { valid_until?: string } }>(config, 'POST', '/sessions', { code });
  }

  close(config: BankConfig, sessionId: string) { return this.call<unknown>(config, 'DELETE', `/sessions/${sessionId}`); }

  async balances(config: BankConfig, uid: string, visitor?: Visitor) {
    return (await this.call<{ balances: EbBalance[] }>(config, 'GET', `/accounts/${uid}/balances`, undefined, visitor)).balances ?? [];
  }

  async transactions(config: BankConfig, uid: string, from: string, visitor?: Visitor): Promise<EbTransaction[]> {
    const all: EbTransaction[] = [];
    let next: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ date_from: from, ...(next ? { continuation_key: next } : {}) });
      const r = await this.call<{ transactions: EbTransaction[]; continuation_key?: string | null }>(config, 'GET', `/accounts/${uid}/transactions?${query}`, undefined, visitor);
      all.push(...(r.transactions ?? []));
      if (!r.continuation_key) return all;
      next = r.continuation_key;
    }
    // Mejor no guardar una lista a medias que dar por completo lo que no lo está.
    throw new BankApiError('TOO_MANY_PAGES', 0);
  }
}
