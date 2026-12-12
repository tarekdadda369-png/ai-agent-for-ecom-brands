/**
 * auth.ts — panel login sessions. Random token in the sessions table; the
 * cookie also carries an HMAC (SESSION_SECRET) so forged cookies are
 * rejected before the DB lookup. HttpOnly, SameSite=Lax, 7 days.
 */
import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { SESSION_SECRET } from '../config.js';
import { getStore, verifySession } from '../db.js';

function signToken(token: string): string {
  if (!SESSION_SECRET) return token;
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
  return `${token}.${mac}`;
}
export function parseSessionCookie(req: Request): string | null {
  const raw = req.headers.cookie ?? '';
  const m = raw.match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return null;
  const value = decodeURIComponent(m[1]);
  if (!SESSION_SECRET) return value;
  const idx = value.lastIndexOf('.');
  if (idx < 0) return null;
  const token = value.slice(0, idx);
  const mac = value.slice(idx + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(token).digest('hex');
  if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) return null;
  return token;
}

export type AuthedRequest = Request & { store?: ReturnType<typeof getStore> };

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = parseSessionCookie(req);
  if (!token) {
    res.status(401).json({ error: 'unauthorized', message: 'Please log in first.' });
    return;
  }
  const store = verifySession(token);
  if (!store) {
    res.status(401).json({ error: 'unauthorized', message: 'Session expired — please log in again.' });
    return;
  }
  req.store = store;
  next();
}

export function setSessionCookie(res: Response, token: string): void {
  res.setHeader('Set-Cookie', `session=${encodeURIComponent(signToken(token))}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800`);
}
export function clearSessionCookie(res: Response): void {
  res.setHeader('Set-Cookie', 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0');
}
