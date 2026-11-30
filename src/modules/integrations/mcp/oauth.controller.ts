import { Body, Controller, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { Public } from '../../../common/decorators/public.decorator';
import { ACCESS_TTL_S, CODE_TTL_S, REFRESH_TTL_S, baseUrl, isAllowedRedirect, pkceMatches, sign, verify } from './oauth.util';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const digest = (v: string) => createHash('sha256').update(v).digest();
const str = (v: unknown) => (typeof v === 'string' ? v : '');

const MAX_FAILS = 5;
const FAIL_WINDOW_MS = 10 * 60 * 1000;

const enabled = () => (process.env.FINEXA_MCP_TOKEN ?? '').trim().length >= 32;

/** Endpoints OAuth + metadatos de descubrimiento (RFC 9728 / 8414 / 7591) para el conector MCP. */
@Public()
@Controller()
export class OauthController {
  private readonly fails = new Map<string, { n: number; since: number }>();
  private readonly usedCodes = new Map<string, number>();

  private tooMany(ip: string) {
    const f = this.fails.get(ip);
    return !!f && Date.now() - f.since < FAIL_WINDOW_MS && f.n >= MAX_FAILS;
  }
  private fail(ip: string) {
    const f = this.fails.get(ip);
    if (!f || Date.now() - f.since >= FAIL_WINDOW_MS) this.fails.set(ip, { n: 1, since: Date.now() });
    else f.n += 1;
  }

  @Get(['.well-known/oauth-protected-resource', '.well-known/oauth-protected-resource/mcp'])
  resourceMetadata(@Req() req: Request, @Res() res: Response) {
    if (!enabled()) return res.status(404).end();
    const b = baseUrl(req);
    return res.json({ resource: `${b}/mcp`, authorization_servers: [b], bearer_methods_supported: ['header'], scopes_supported: ['mcp'] });
  }

  @Get(['.well-known/oauth-authorization-server', '.well-known/oauth-authorization-server/mcp', '.well-known/openid-configuration'])
  serverMetadata(@Req() req: Request, @Res() res: Response) {
    if (!enabled()) return res.status(404).end();
    const b = baseUrl(req);
    return res.json({
      issuer: b,
      authorization_endpoint: `${b}/oauth/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp'],
    });
  }

  /** Registro dinámico de cliente: el client_id es un token firmado que recuerda las redirect_uri (sin estado). */
  @Post('oauth/register')
  @HttpCode(201)
  register(@Body() body: any, @Res({ passthrough: true }) res: Response) {
    if (!enabled()) { res.status(404); return; }
    const uris: string[] = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(str) : [];
    if (!uris.length || uris.length > 10 || !uris.every(isAllowedRedirect)) {
      res.status(400);
      return { error: 'invalid_redirect_uri', error_description: 'redirect_uri no permitida' };
    }
    return {
      client_id: sign({ typ: 'client', ru: uris }),
      client_name: str(body?.client_name).slice(0, 100) || 'MCP client',
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    };
  }

  private checkAuthorize(q: Record<string, unknown>): { ok: true; cid: string; ru: string; cc: string; state: string } | { ok: false; msg: string } {
    const client = verify(str(q.client_id), 'client');
    const ru = str(q.redirect_uri);
    if (!client || !Array.isArray(client.ru) || !(client.ru as string[]).includes(ru) || !isAllowedRedirect(ru)) return { ok: false, msg: 'Cliente o redirect_uri no válidos.' };
    if (str(q.response_type) !== 'code') return { ok: false, msg: 'response_type debe ser "code".' };
    if (str(q.code_challenge_method) !== 'S256' || str(q.code_challenge).length < 43) return { ok: false, msg: 'Se requiere PKCE (S256).' };
    return { ok: true, cid: str(q.client_id), ru, cc: str(q.code_challenge), state: str(q.state) };
  }

  private page(q: Record<string, unknown>, error?: string) {
    const hidden = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(str(q[k]))}">`).join('');
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Finexa · Autorizar</title>
<style>body{font-family:system-ui,sans-serif;background:#0f1115;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}form{background:#1a1d24;padding:28px;border-radius:14px;width:min(360px,90vw)}h1{font-size:18px;margin:0 0 6px}p{color:#9aa;font-size:14px}input[type=password]{width:100%;padding:10px;border-radius:8px;border:1px solid #333;background:#0f1115;color:#eee;box-sizing:border-box;margin:10px 0}button{width:100%;padding:10px;border:0;border-radius:8px;background:#fff;color:#000;font-weight:600;cursor:pointer}.e{color:#ff7b7b}</style></head>
<body><form method="post" action="/oauth/authorize"><h1>Conectar Claude con Finexa</h1><p>Introduce el token de acceso del MCP para permitir que Claude gestione tus viajes.</p>${error ? `<p class="e">${esc(error)}</p>` : ''}${hidden}<input type="password" name="password" placeholder="Token de acceso" autofocus required><button type="submit">Autorizar</button></form></body></html>`;
  }

  @Get('oauth/authorize')
  authorizeForm(@Query() q: Record<string, unknown>, @Res() res: Response) {
    if (!enabled()) return res.status(404).end();
    const c = this.checkAuthorize(q);
    if (!c.ok) return res.status(400).type('text/plain').send(c.msg);
    return res.type('html').send(this.page(q));
  }

  @Post('oauth/authorize')
  authorizeSubmit(@Body() body: Record<string, unknown>, @Req() req: Request, @Res() res: Response) {
    if (!enabled()) return res.status(404).end();
    const c = this.checkAuthorize(body);
    if (!c.ok) return res.status(400).type('text/plain').send(c.msg);
    const ip = req.ip ?? 'unknown';
    if (this.tooMany(ip)) return res.status(429).type('html').send(this.page(body, 'Demasiados intentos. Espera 10 minutos.'));

    const expected = (process.env.FINEXA_MCP_TOKEN ?? '').trim();
    const given = str(body.password).trim();
    if (!given || !timingSafeEqual(digest(given), digest(expected))) {
      this.fail(ip);
      return res.status(401).type('html').send(this.page(body, 'Token incorrecto.'));
    }
    const code = sign({ typ: 'code', cid: c.cid, ru: c.ru, cc: c.cc, exp: Date.now() + CODE_TTL_S * 1000 });
    const url = new URL(c.ru);
    url.searchParams.set('code', code);
    if (c.state) url.searchParams.set('state', c.state);
    return res.redirect(302, url.toString());
  }

  @Post('oauth/token')
  @HttpCode(200)
  token(@Body() body: Record<string, unknown>, @Res({ passthrough: true }) res: Response) {
    if (!enabled()) { res.status(404); return; }
    res.setHeader('Cache-Control', 'no-store');
    const bad = (error: string, description: string) => { res.status(400); return { error, error_description: description }; };
    const issue = () => ({
      access_token: sign({ typ: 'access', exp: Date.now() + ACCESS_TTL_S * 1000 }),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: sign({ typ: 'refresh', exp: Date.now() + REFRESH_TTL_S * 1000 }),
      scope: 'mcp',
    });

    const grant = str(body.grant_type);
    if (grant === 'authorization_code') {
      const code = verify(str(body.code), 'code');
      if (!code) return bad('invalid_grant', 'Código inválido o caducado');
      const used = str(body.code);
      for (const [k, exp] of this.usedCodes) if (exp < Date.now()) this.usedCodes.delete(k);
      if (this.usedCodes.has(used)) return bad('invalid_grant', 'Código ya usado');
      if (str(body.redirect_uri) !== code.ru) return bad('invalid_grant', 'redirect_uri no coincide');
      if (body.client_id && str(body.client_id) !== code.cid) return bad('invalid_grant', 'client_id no coincide');
      if (!pkceMatches(str(body.code_verifier), str(code.cc))) return bad('invalid_grant', 'PKCE no válido');
      this.usedCodes.set(used, Date.now() + CODE_TTL_S * 1000);
      return issue();
    }
    if (grant === 'refresh_token') {
      if (!verify(str(body.refresh_token), 'refresh')) return bad('invalid_grant', 'refresh_token inválido o caducado');
      return issue();
    }
    return bad('unsupported_grant_type', 'grant_type no soportado');
  }
}
