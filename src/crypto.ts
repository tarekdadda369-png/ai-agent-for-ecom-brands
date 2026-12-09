/**
 * crypto.ts — token encryption for v2.
 *
 * Instagram access tokens are stored encrypted (AES-256-GCM) using
 * TOKEN_ENC_KEY from env. Key formats accepted:
 *   - 64 hex chars (32 raw bytes), or
 *   - exactly 32 characters, or
 *   - anything else -> SHA-256 of the string (documented fallback).
 * If TOKEN_ENC_KEY is not set, encryptToken() returns null and the
 * caller stores the token unencrypted with a loud warning + marks the
 * connection not ready (see index.ts OAuth callback).
 */
import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

export function encryptionKey(): Buffer | null {
  const k = process.env.TOKEN_ENC_KEY ?? '';
  if (!k) return null;
  if (/^[0-9a-fA-F]{64}$/.test(k)) return Buffer.from(k, 'hex');
  if (k.length === 32) return Buffer.from(k, 'utf8');
  return crypto.createHash('sha256').update(k).digest();
}

export function encryptToken(plain: string): string | null {
  const key = encryptionKey();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, ct]).toString('base64');
}

export function decryptToken(enc: string | null | undefined): string | null {
  if (!enc) return null;
  if (!enc.startsWith(PREFIX)) return enc; // stored unencrypted (TOKEN_ENC_KEY was missing) — caller warns
  const key = encryptionKey();
  if (!key) return null;
  try {
    const buf = Buffer.from(enc.slice(PREFIX.length), 'base64');
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}
