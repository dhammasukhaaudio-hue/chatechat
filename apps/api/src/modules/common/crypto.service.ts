import crypto from 'crypto';

const PREFIX = 'enc:v1:';
let keyWarningLogged = false;

function getEncryptionKey(): Buffer {
  const configured = process.env.ENCRYPTION_KEY || process.env.JWT_SECRET;
  if (!configured && !keyWarningLogged) {
    keyWarningLogged = true;
    console.warn(
      '⚠️ [SECURITY] ENCRYPTION_KEY / JWT_SECRET env var not set; using deterministic derived key. Set ENCRYPTION_KEY in production.'
    );
  }
  const seed = configured || process.env.DATABASE_URL || 'chatechat-dev-fallback-key';
  return crypto.createHash('sha256').update(seed).digest();
}

/**
 * Encrypt sensitive secrets (bot tokens, access tokens) using AES-256-GCM.
 */
export function encryptSecret(plain: string): string {
  if (!plain || typeof plain !== 'string') return plain;
  if (plain.startsWith(PREFIX)) return plain;

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypt secrets protected with AES-256-GCM.
 * Returns legacy plaintext values as-is for zero-data-loss backward compatibility.
 */
export function decryptSecret(value: string): string {
  if (!value || typeof value !== 'string') return value;
  if (!value.startsWith(PREFIX)) return value;

  try {
    const payload = value.slice(PREFIX.length);
    const [ivHex, tagHex, cipherHex] = payload.split(':');
    if (!ivHex || !tagHex || !cipherHex) return value;

    const key = getEncryptionKey();
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const encrypted = Buffer.from(cipherHex, 'hex');

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err: any) {
    console.warn('⚠️ [CRYPTO] Failed to decrypt secret value:', err?.message);
    return value;
  }
}

/**
 * Decrypt known credential secret keys in a channel credentials JSON object.
 */
export function decryptCredentialsMap(rawCreds?: Record<string, any> | null): Record<string, any> {
  const out: Record<string, any> = { ...(rawCreds || {}) };
  for (const key of [
    'token',
    'botToken',
    'pageAccessToken',
    'accessToken',
    'authToken',
    'appSecret',
    'clientSecret',
    'verifyToken',
  ]) {
    if (typeof out[key] === 'string' && out[key]) {
      out[key] = decryptSecret(out[key]);
    }
  }
  return out;
}
