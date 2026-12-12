/**
 * signature.ts — Meta webhook signature check: HMAC SHA-256 over the RAW body
 * with the Instagram app secret or the Meta app secret (either may sign).
 */
import crypto from 'node:crypto';
import type { Request } from 'express';
import { APP_SECRET, IG_APP_SECRET } from '../config.js';

export function verifySignature(req: Request): boolean {
  const secrets = [APP_SECRET, IG_APP_SECRET].filter(Boolean);
  if (secrets.length === 0) return true;
  const sig = req.headers['x-hub-signature-256'] as string | undefined;
  if (!sig?.startsWith('sha256=')) {
    console.warn(`[webhook] Signature check failed: no valid X-Hub-Signature-256 header (got: ${sig ? `present, ${sig.length} chars` : 'missing'}).`);
    return false;
  }
  const raw = (req as any).rawBody as Buffer | undefined;
  if (!raw) {
    console.warn('[webhook] Signature check failed: raw body missing, cannot verify.');
    return false;
  }
  for (const secret of secrets) {
    const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
    if (sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return true;
  }
  console.warn(
    `[webhook] Signature mismatch: received ${sig.length} chars, expected 71 chars, APP_SECRET length ${APP_SECRET.length}, IG_APP_SECRET length ${IG_APP_SECRET.length}. ` +
      'Neither secret matches — for Instagram Login apps Meta signs with the Instagram app secret (Instagram > API setup with Instagram login > Business login settings), not the Meta App Secret in Settings > Basic.',
  );
  return false;
}
