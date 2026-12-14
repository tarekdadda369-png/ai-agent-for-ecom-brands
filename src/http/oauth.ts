/**
 * oauth.ts — "Connect Instagram" (Business Login for Instagram).
 * start → instagram.com authorize → callback: code → short token → long-lived
 * token (60 days, auto-renewed) → encrypted + saved → webhook subscription.
 */
import type { Express, Request, Response } from 'express';
import { APP_SECRET, FRONTEND_URL, IG_APP_ID, IG_APP_SECRET, META_API_VERSION, META_GRAPH_BASE } from '../config.js';
import { clearDemoSeed, consumeOAuthState, createOAuthState, getDb, getStore, saveConnection, setSetting } from '../db.js';
import { encryptToken } from '../crypto.js';
import { requireAuth, type AuthedRequest } from './auth.js';

export function registerOAuthRoutes(app: Express): void {
  const OAUTH_SCOPES: Record<string, string> = {
    messages: 'instagram_business_manage_messages',
    comments: 'instagram_business_manage_comments',
  };

  app.use('/auth/meta', requireAuth);

  app.get('/auth/meta/:platform/start', (req: AuthedRequest, res: Response) => {
    const platform = req.params.platform;
    if (platform !== 'instagram') {
      res.status(400).json({ error: 'unsupported_platform', message: `Platform '${platform}' is not supported yet — only 'instagram'.` });
      return;
    }
    if (!IG_APP_ID) {
      res.status(400).json({ error: 'missing_ig_app_id', message: 'IG_APP_ID is not set on the server. Add it to .env / Render env vars.' });
      return;
    }
    const caps = String(req.query.capabilities ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    const scopes = new Set<string>(['instagram_business_basic']);
    if (caps.length === 0) {
      scopes.add(OAUTH_SCOPES.messages);
      scopes.add(OAUTH_SCOPES.comments);
    } else {
      for (const c of caps) if (OAUTH_SCOPES[c]) scopes.add(OAUTH_SCOPES[c]);
    }
    const redirectUri = `${req.protocol}://${req.get('host')}/auth/meta/instagram/callback`;
    const state = createOAuthState(req.store?.id ?? 'store-1');
    // Business Login for Instagram: the login page lives at instagram.com,
    // NOT facebook.com/dialog/oauth. The Facebook dialog takes the Meta App ID
    // as client_id, so sending it the Instagram App ID fails with
    // "invalid app id". instagram.com/oauth/authorize takes the Instagram
    // App ID — and enable_fb_login=0 forces a pure Instagram login.
    const url = new URL('https://www.instagram.com/oauth/authorize');
    url.searchParams.set('client_id', IG_APP_ID);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', [...scopes].join(','));
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('state', state);
    url.searchParams.set('enable_fb_login', '0');
    if (String(req.query.format ?? '') === 'json') {
      res.json({ authorizationUrl: url.toString() });
      return;
    }
    res.redirect(url.toString());
  });

  app.get('/auth/meta/instagram/callback', async (req: Request, res: Response) => {
    const { code, state } = req.query as Record<string, string | undefined>;
    const redirectUri = `${req.protocol}://${req.get('host')}/auth/meta/instagram/callback`;
    const frontendBase = FRONTEND_URL || '/';
    const fail = (message: string) => res.redirect(`${frontendBase}${frontendBase.includes('?') ? '&' : '?'}connected=instagram&error=${encodeURIComponent(message)}`);
    if (!code || !state || !consumeOAuthState(state)) {
      fail('Invalid or expired OAuth state — please try connecting again.');
      return;
    }
    const clientSecret = IG_APP_SECRET || APP_SECRET;
    try {
      // 1. Short-lived token. The code exchange lives at api.instagram.com
      //    (graph.instagram.com answers "Invalid OAuth 2.0 Access Token").
      const shortRes = await fetch('https://api.instagram.com/oauth/access_token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: IG_APP_ID, client_secret: clientSecret, grant_type: 'authorization_code',
          redirect_uri: redirectUri, code,
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!shortRes.ok) throw new Error(`short-lived token exchange failed: ${shortRes.status} ${await shortRes.text()}`);
      // Instagram Login answers {data:[{access_token,user_id,permissions}]};
      // older apps answer {access_token,user_id}. Accept both.
      const shortRaw = (await shortRes.json()) as any;
      const shortData = (Array.isArray(shortRaw?.data) ? shortRaw.data[0] : shortRaw) as { access_token?: string; user_id?: string | number };
      if (!shortData?.access_token) throw new Error(`short-lived token missing in the answer (keys: ${Object.keys(shortRaw ?? {}).join(',')})`);
      // 2. Long-lived token.
      const longRes = await fetch(
        `https://graph.instagram.com/access_token?${new URLSearchParams({
          grant_type: 'ig_exchange_token', client_secret: clientSecret, access_token: shortData.access_token,
        })}`,
        { signal: AbortSignal.timeout(10000) },
      );
      if (!longRes.ok) throw new Error(`long-lived token exchange failed: ${longRes.status} ${await longRes.text()}`);
      const longData = (await longRes.json()) as { access_token: string; expires_in?: number };
      // 3. Who is this account?
      const meRes = await fetch(
        `${META_GRAPH_BASE}/me?${new URLSearchParams({ fields: 'id,user_id,username,name', access_token: longData.access_token })}`,
        { signal: AbortSignal.timeout(10000) },
      );
      if (!meRes.ok) throw new Error(`fetching /me failed: ${meRes.status}`);
      const meRaw = (await meRes.json()) as { id: string; user_id?: string | number; username?: string; name?: string };
      // user_id = the professional account id webhooks use (17841…); id is app-scoped.
      const me = { ...meRaw, id: String(meRaw.user_id ?? meRaw.id) };
      console.log(`[oauth] Connecting @${me.username ?? '?'} (${me.id})`);
      // The shop's name in replies = this account's name.
      const shopName = me.name?.trim() || (me.username ? `@${me.username}` : '');
      if (shopName) setSetting('account_display_name', shopName);
      // 4. Encrypt + save. Without TOKEN_ENC_KEY we still store it (the
      //    store asked to connect) but LOUDLY warn and mark not ready.
      const enc = encryptToken(longData.access_token);
      if (!enc) {
        console.warn('[oauth] ⚠️  TOKEN_ENC_KEY is not set — Instagram token stored UNENCRYPTED and connection marked NOT READY. Set TOKEN_ENC_KEY and reconnect.');
      }
      const expiresAt = longData.expires_in
        ? new Date(Date.now() + longData.expires_in * 1000).toISOString()
        : null;
      saveConnection({
        igId: me.id, igUsername: me.username ?? null,
        tokenEnc: enc ?? longData.access_token, tokenEncrypted: !!enc,
        tokenExpiresAt: expiresAt, tokenRefreshedAt: new Date().toISOString(), ready: !!enc,
        note: enc ? null : 'Token stored unencrypted — set TOKEN_ENC_KEY and reconnect Instagram.',
      });
      // First real connection: the demo seed must not masquerade as this
      // store's reality — fake orders, fake numbers and fake prices go away.
      // clearDemoSeed only removes seed rows; real rows are never touched.
      const cleared = clearDemoSeed();
      const clearedTotal = Object.values(cleared).reduce((a, b) => a + b, 0);
      if (clearedTotal > 0) console.log(`[oauth] Cleared demo seed: ${JSON.stringify(cleared)}`);
      // The panel shows the connected account, not the demo store name.
      if (me.username && getStore().name === 'Abaya Store — Demo') {
        getDb().prepare('UPDATE stores SET name = ? WHERE id = ?').run(`@${me.username}`, 'store-1');
      }
      // 5. Subscribe the account to webhooks (messages + comments).
      try {
        const subRes = await fetch(`${META_GRAPH_BASE}/${META_API_VERSION}/${me.id}/subscribed_apps`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${longData.access_token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscribed_fields: 'messages,comments' }),
          signal: AbortSignal.timeout(10000),
        });
        if (!subRes.ok) console.warn('[oauth] Webhook subscription failed:', subRes.status, await subRes.text());
        else console.log(`[oauth] Instagram connected: ${me.username ?? me.id} (${me.id}) — subscribed to messages + comments.`);
      } catch (err) {
        console.warn('[oauth] Webhook subscription error (token still saved):', err);
      }
      res.redirect(`${frontendBase}${frontendBase.includes('?') ? '&' : '?'}connected=instagram`);
    } catch (err) {
      console.error('[oauth] Callback failed:', err);
      fail('Instagram connection failed — please try again.');
    }
  });
}
