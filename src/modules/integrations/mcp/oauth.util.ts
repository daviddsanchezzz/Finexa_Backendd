import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * OAuth 2.1 mínimo y SIN ESTADO para que clientes MCP que solo hablan OAuth (la app de Claude)
 * puedan conectarse. Todo (client_id, códigos, tokens) son JSON firmados con HMAC-SHA256 derivado
 * de FINEXA_MCP_TOKEN: no se guarda nada en base de datos y rotar el token revoca todo.
 */

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export const secretKey = () => {
  const t = (process.env.FINEXA_MCP_TOKEN ?? '').trim();
  return createHash('sha256').update(`finexa-mcp-oauth:${t}`).digest();
};

export type TokenType = 'client' | 'code' | 'access' | 'refresh';
export interface Claims { typ: TokenType; exp?: number; [k: string]: unknown }

export function sign(claims: Claims): string {
  const body = b64u(JSON.stringify({ ...claims, jti: randomUUID() }));
  const mac = createHmac('sha256', secretKey()).update(body).digest('base64url');
  return `${body}.${mac}`;
}

export function verify(token: string | undefined, typ: TokenType, now = Date.now()): Claims | null {
  if (!token || token.length > 4096) return null;
  const [body, mac, extra] = token.split('.');
  if (!body || !mac || extra !== undefined) return null;
  const expected = createHmac('sha256', secretKey()).update(body).digest();
  let given: Buffer;
  try { given = Buffer.from(mac, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Claims;
    if (c.typ !== typ) return null;
    if (c.exp !== undefined && now >= c.exp) return null;
    return c;
  } catch { return null; }
}

/** redirect_uri permitidas: callbacks de Claude (https) y localhost (Claude Code / herramientas locales). */
export function isAllowedRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return u.hostname === 'claude.ai' || u.hostname.endsWith('.claude.ai') || u.hostname === 'claude.com' || u.hostname.endsWith('.claude.com');
    if (u.protocol === 'http:') return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
    return false;
  } catch { return false; }
}

export const pkceMatches = (verifier: string, challenge: string) =>
  verifier.length >= 43 && verifier.length <= 128 && createHash('sha256').update(verifier).digest('base64url') === challenge;

export function baseUrl(req: { headers: Record<string, string | string[] | undefined>; protocol?: string }): string {
  const fixed = (process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/$/, '');
  if (fixed) return fixed;
  const h = (k: string) => { const v = req.headers[k]; return (Array.isArray(v) ? v[0] : v)?.split(',')[0].trim(); };
  const proto = h('x-forwarded-proto') ?? req.protocol ?? 'https';
  const host = h('x-forwarded-host') ?? h('host') ?? 'localhost';
  return `${proto}://${host}`;
}

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 60 * 60 * 24 * 90;
export const CODE_TTL_S = 300;
