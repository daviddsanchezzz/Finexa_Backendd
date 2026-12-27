import { createCipheriv, createDecipheriv, createPrivateKey, KeyObject, randomBytes } from 'node:crypto';

export interface BankConfig {
  appId: string;
  privateKey: KeyObject;
  dataKey: Buffer;
  redirectUrl: string;
}

/**
 * Sin las cuatro variables bien puestas la conexión con bancos no existe: ni rutas útiles ni lecturas automáticas.
 * Nunca se registra el valor de ninguna.
 */
export function readBankConfig(env: NodeJS.ProcessEnv = process.env): BankConfig | null {
  const appId = (env.ENABLE_BANKING_APP_ID ?? '').trim();
  const pem = (env.ENABLE_BANKING_PRIVATE_KEY ?? '').replace(/\\n/g, '\n').trim();
  const dataKey = Buffer.from((env.BANK_DATA_KEY ?? '').trim(), 'base64');
  const redirectUrl = (env.BANK_REDIRECT_URL ?? '').trim();
  if (!appId || !pem || dataKey.length !== 32 || !/^https:\/\/\S+$/.test(redirectUrl)) return null;
  try {
    const privateKey = createPrivateKey(pem);
    return privateKey.asymmetricKeyType === 'rsa' ? { appId, privateKey, dataKey, redirectUrl } : null;
  } catch {
    return null;
  }
}

/** AES-256-GCM: lo que da acceso al banco no se guarda en claro. */
export function seal(text: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

export function unseal(sealed: string, key: Buffer): string {
  const raw = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}
