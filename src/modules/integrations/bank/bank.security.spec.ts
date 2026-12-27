import { createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readBankConfig, seal, unseal } from './bank.config';
import { EnableBankingClient, visitorFrom } from './enable-banking.client';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const env: any = { ENABLE_BANKING_APP_ID: 'app', ENABLE_BANKING_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }), BANK_DATA_KEY: randomBytes(32).toString('base64'), BANK_REDIRECT_URL: 'https://x.test/cb', BANK_USER_EMAILS: 'Yo@x.test' };

describe('seguridad de los bancos', () => {
  afterEach(() => jest.restoreAllMocks());

  it('está apagado si falta algo o está mal', () => {
    expect(readBankConfig(env)).not.toBeNull();
    expect(readBankConfig({})).toBeNull();
    expect(readBankConfig(env)!.emails).toEqual(['yo@x.test']);
    expect(readBankConfig({ ...env, BANK_APP_URL: 'https://a.test/"><script>' })!.appUrl).toBe('');
    for (const bad of [{ BANK_DATA_KEY: 'corta' }, { ENABLE_BANKING_PRIVATE_KEY: 'no' }, { BANK_REDIRECT_URL: 'http://x.test' }, { ENABLE_BANKING_APP_ID: '' }, { BANK_USER_EMAILS: '' }]) expect(readBankConfig({ ...env, ...bad })).toBeNull();
  });
  it('sin clave de cifrado propia, la saca de la privada: siempre la misma y distinta para cada una', () => {
    const { BANK_DATA_KEY: _, ...rest } = env;
    const key = readBankConfig(rest)!.dataKey;
    expect(key).toHaveLength(32);
    expect(readBankConfig({ ...rest, BANK_DATA_KEY: '' })!.dataKey.equals(key)).toBe(true);
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(readBankConfig({ ...rest, ENABLE_BANKING_PRIVATE_KEY: other })!.dataKey.equals(key)).toBe(false);
    expect(readBankConfig(env)!.dataKey.toString('base64')).toBe(env.BANK_DATA_KEY);
  });
  it('cifra el permiso y nota si lo cambian', () => {
    const key = randomBytes(32);
    const s = seal('sesion', key);
    expect(s).not.toContain('sesion');
    expect(unseal(s, key)).toBe('sesion');
    const raw = Buffer.from(s, 'base64');
    raw[raw.length - 1] ^= 1;
    expect(() => unseal(raw.toString('base64'), key)).toThrow();
    expect(() => unseal(s, randomBytes(32))).toThrow();
  });
  it('firma un token corto', () => {
    const [h, b, s] = new EnableBankingClient().token(readBankConfig(env)!, 1_000_000).split('.');
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${b}`), createPublicKey(privateKey), Buffer.from(s, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toEqual({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: 1000, exp: 1300 });
  });
  it('no puede pedir un pago ni salirse de las rutas de lectura', async () => {
    const net = jest.spyOn(globalThis, 'fetch');
    const client = new EnableBankingClient();
    for (const [m, p] of [['POST', '/payments'], ['GET', '/payments/1'], ['POST', '/accounts/a/transactions'], ['DELETE', '/accounts/a'], ['GET', '/accounts/../payments/balances']] as any) {
      await expect(client.call(readBankConfig(env)!, m, p)).rejects.toMatchObject({ code: 'FORBIDDEN_OPERATION' });
    }
    expect(net).not.toHaveBeenCalled();
  });
  it('dice al banco que estás delante solo si lo has pedido tú', async () => {
    const sent: any[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_: any, o: any) => { sent.push(o.headers); return new Response(JSON.stringify({ balances: [], transactions: [] })); });
    const client = new EnableBankingClient();
    const config = readBankConfig(env)!;
    await client.balances(config, 'a');
    await client.transactions(config, 'a', '2026-01-01', visitorFrom('203.0.113.7, 10.0.0.1', 'Navegador'));
    expect(sent[0]).not.toHaveProperty('Psu-Ip-Address');
    expect(sent[1]).toMatchObject({ 'Psu-Ip-Address': '203.0.113.7', 'Psu-User-Agent': 'Navegador' });
    expect(visitorFrom('::ffff:203.0.113.7', 'x')!.ip).toBe('203.0.113.7');
    for (const [ip, agent] of [['', 'x'], ['no', 'x'], ['203.0.113.7', ''], [undefined, undefined]]) expect(visitorFrom(ip, agent)).toBeUndefined();
    expect(visitorFrom('203.0.113.7', 'a\r\nX: 1')!.agent).toBe('aX: 1');
  });
  it('el módulo no escribe en ninguna tabla de Finexa', () => {
    const code = readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts')).map((f) => readFileSync(join(__dirname, f), 'utf8')).join('\n');
    expect(code).not.toMatch(/TransactionsService|WalletsService|\$executeRaw|\$queryRaw/);
    const writes = [...code.matchAll(/(?:prisma|db)\.(\w+)\s*\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\b/g)].map((m) => m[1]);
    expect(writes.length).toBeGreaterThan(5);
    expect(writes.filter((t) => !/^bank/.test(t))).toEqual([]);
  });
});
