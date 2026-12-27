import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { PrismaService } from '../../../common/prisma/prisma.service';
import { TripsService } from '../../trips/trips.service';
import { WorldService } from '../../world/world.service';
import { BookingExtractService } from '../../trips/ai-extract/booking-extract.service';
import { McpController } from './mcp.controller';
import { McpGuard } from './mcp.guard';
import { McpService } from './mcp.service';
import { OauthController } from './oauth.controller';
import { isAllowedRedirect, pkceMatches, sign, verify } from './oauth.util';

const TOKEN = 'z'.repeat(40);
const CB = 'https://claude.ai/api/mcp/auth_callback';
const H = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };

describe('OAuth del MCP', () => {
  let app: INestApplication;
  const getTrips = jest.fn().mockResolvedValue([{ id: 1, name: 'Roma' }]);
  const srv = () => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.FINEXA_MCP_TOKEN = TOKEN;
    process.env.FINEXA_MCP_USER_EMAIL = 'yo@example.com';
    delete process.env.PUBLIC_BASE_URL;
    const mod = await Test.createTestingModule({
      controllers: [McpController, OauthController],
      providers: [
        McpService, McpGuard,
        { provide: PrismaService, useValue: { user: { findFirst: jest.fn().mockResolvedValue({ id: 42 }) } } },
        { provide: TripsService, useValue: { getTrips } },
        { provide: BookingExtractService, useValue: {} },
        { provide: WorldService, useValue: {} },
      ],
    }).compile();
    app = mod.createNestApplication();
    await app.init();
  });
  afterAll(() => app.close());

  it('401 sin token anuncia dónde está el OAuth y publica metadatos', async () => {
    const r = await srv().post('/mcp').set(H).set('Host', 'api.example.com').set('X-Forwarded-Proto', 'https').send({}).expect(401);
    expect(r.headers['www-authenticate']).toContain('https://api.example.com/.well-known/oauth-protected-resource');
    const meta = await srv().get('/.well-known/oauth-authorization-server').set('Host', 'api.example.com').expect(200);
    expect(meta.body.registration_endpoint).toBe('http://api.example.com/oauth/register');
    expect(meta.body.code_challenge_methods_supported).toEqual(['S256']);
    await srv().get('/.well-known/oauth-protected-resource').expect(200);
  });

  it('flujo completo: registro → autorizar (PKCE) → token → /mcp → refresh', async () => {
    const reg = await srv().post('/oauth/register').send({ redirect_uris: [CB], client_name: 'Claude' }).expect(201);
    const clientId = reg.body.client_id;

    const verifier = 'v'.repeat(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = { response_type: 'code', client_id: clientId, redirect_uri: CB, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz' };

    await srv().get('/oauth/authorize').query(q).expect(200).expect(/Token de acceso/);
    await srv().post('/oauth/authorize').type('form').send({ ...q, password: 'mal' }).expect(401);
    const ok = await srv().post('/oauth/authorize').type('form').send({ ...q, password: TOKEN }).expect(302);
    const loc = new URL(ok.headers.location);
    expect(loc.origin + loc.pathname).toBe(CB);
    expect(loc.searchParams.get('state')).toBe('xyz');
    const code = loc.searchParams.get('code')!;

    // PKCE incorrecto → error
    await srv().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, redirect_uri: CB, code_verifier: 'x'.repeat(64), client_id: clientId }).expect(400);
    const tok = await srv().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, redirect_uri: CB, code_verifier: verifier, client_id: clientId }).expect(200);
    expect(tok.body.token_type).toBe('Bearer');
    // el código es de un solo uso
    await srv().post('/oauth/token').type('form').send({ grant_type: 'authorization_code', code, redirect_uri: CB, code_verifier: verifier, client_id: clientId }).expect(400);

    const call = await srv().post('/mcp').set(H).set('Authorization', `Bearer ${tok.body.access_token}`).send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_trips', arguments: {} } }).expect(200);
    expect(call.body.result.content[0].text).toContain('Roma');

    const ref = await srv().post('/oauth/token').type('form').send({ grant_type: 'refresh_token', refresh_token: tok.body.refresh_token }).expect(200);
    expect(ref.body.access_token).toBeTruthy();
    // un refresh_token no vale como access token
    await srv().post('/mcp').set(H).set('Authorization', `Bearer ${tok.body.refresh_token}`).send({}).expect(401);
  });

  it('rechaza redirect_uri ajenas y clientes falsos', async () => {
    await srv().post('/oauth/register').send({ redirect_uris: ['https://evil.example/cb'] }).expect(400);
    const q = { response_type: 'code', client_id: 'falso', redirect_uri: CB, code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' };
    await srv().get('/oauth/authorize').query(q).expect(400);
  });

  it('utilidades: tokens caducados/manipulados, redirects y PKCE', () => {
    expect(verify(sign({ typ: 'access', exp: Date.now() - 1 }), 'access')).toBeNull();
    const t = sign({ typ: 'access', exp: Date.now() + 1000 });
    expect(verify(t, 'access')).not.toBeNull();
    expect(verify(t, 'refresh')).toBeNull();
    expect(verify(t.slice(0, -2) + 'AA', 'access')).toBeNull();
    expect(isAllowedRedirect('http://localhost:8080/cb')).toBe(true);
    expect(isAllowedRedirect('https://claude.ai.evil.com/cb')).toBe(false);
    expect(pkceMatches('short', 'x')).toBe(false);
  });
});
