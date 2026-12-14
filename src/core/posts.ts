/**
 * posts.ts — which product a post is about, and the shop's own name.
 *
 * A customer comments "بشحال؟" on a post. The comment says nothing about the
 * product, but the post does: we read its caption once from Instagram and
 * match it to the catalog (cached in settings). The store can also pin a
 * product to a post by hand (panel/API), which always wins.
 *
 * Fallbacks, in order: manual pin → caption match → the only product in the
 * catalog → the product named in the comment itself → unknown (the DM then
 * shows the catalog).
 */
import { META_API_VERSION, META_GRAPH_BASE } from '../config.js';
import { getSetting, setSetting } from '../db.js';
import { findProduct, getProducts, type Product } from './catalog.js';
import { resolveToken } from './account.js';
import { chatWithTools } from '../agent/llm.js';

type PostInfo = { productId: string | null; caption: string; at: string };

const key = (postId: string) => `post_info:${postId}`;
const pinKey = (postId: string) => `post_product:${postId}`;

/** Pin a product to a post by hand (wins over the caption). Empty id unpins. */
export function pinPostProduct(postId: string, productId: string): void {
  setSetting(pinKey(postId), productId);
}

type PostMeta = { caption: string; imageUrl: string | null };

async function fetchPost(postId: string): Promise<PostMeta | null> {
  const token = resolveToken();
  if (!token || !postId) return null;
  try {
    const res = await fetch(
      `${META_GRAPH_BASE}/${META_API_VERSION}/${postId}?${new URLSearchParams({ fields: 'caption,media_type,media_url,thumbnail_url', access_token: token })}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) {
      console.warn(`[post] Could not read post ${postId}: ${res.status} ${(await res.text()).slice(0, 200)}`);
      return null;
    }
    const d = (await res.json()) as { caption?: string; media_type?: string; media_url?: string; thumbnail_url?: string };
    const imageUrl = d.media_type === 'VIDEO' ? d.thumbnail_url ?? null : d.media_url ?? d.thumbnail_url ?? null;
    return { caption: d.caption ?? '', imageUrl };
  } catch (err) {
    console.warn(`[post] Could not read post ${postId}:`, (err as Error).message);
    return null;
  }
}

/** Keywords found nothing: ask the AI once per post (caption + photo). Tiny cost, cached. */
async function aiMatchProduct(meta: PostMeta, products: Product[]): Promise<Product | null> {
  if (products.length === 0) return null;
  const list = products.map((p) => `${p.id}: ${p.name_en}${p.name_ar ? ` / ${p.name_ar}` : ''}${p.name_fr ? ` / ${p.name_fr}` : ''}`).join('\n');
  const text = `Which ONE product of this shop is this Instagram post about? Answer with the product id only, or "none".\n\nProducts:\n${list}\n\nCaption: ${meta.caption.slice(0, 800) || '(no caption)'}`;
  const content: unknown[] = [{ type: 'text', text }];
  if (meta.imageUrl) content.push({ type: 'image_url', image_url: { url: meta.imageUrl } });
  try {
    const r = await chatWithTools([{ role: 'user', content }]);
    const answer = (r?.content ?? '').trim().toLowerCase();
    return products.find((p) => answer.includes(p.id.toLowerCase())) ?? null;
  } catch {
    return null;
  }
}

/** The product a post is about, plus its caption (for the AI's context). */
export async function getPostProduct(postId: string, commentText = ''): Promise<{ product: Product | null; caption: string }> {
  const products = getProducts();
  const byId = (id: string | null | undefined) => (id ? products.find((p) => p.id === id) ?? null : null);
  const pinned = postId ? byId(getSetting(pinKey(postId), '')) : null;

  let info: PostInfo | null = null;
  try {
    const raw = postId ? getSetting(key(postId), '') : '';
    info = raw ? (JSON.parse(raw) as PostInfo) : null;
  } catch {
    info = null;
  }
  // Read the caption once per post (retry an unmatched post after 1 hour).
  const stale = !info || (!info.productId && Date.now() - new Date(info.at).getTime() > 3600_000);
  if (postId && stale) {
    const meta = await fetchPost(postId);
    if (meta !== null) {
      const caption = meta.caption;
      let match: Product | null = (caption ? findProduct(caption) : undefined) ?? null;
      let how = 'caption';
      if (!match) {
        match = await aiMatchProduct(meta, products);
        how = 'AI (caption + photo)';
      }
      info = { productId: match?.id ?? null, caption: caption.slice(0, 500), at: new Date().toISOString() };
      setSetting(key(postId), JSON.stringify(info));
      console.log(`[post] Post ${postId} → ${match ? `${match.id} (by ${how})` : `no product found (caption: ${JSON.stringify(caption.slice(0, 80))})`}`);
    }
  }
  const product = pinned
    ?? byId(info?.productId)
    ?? (products.length === 1 ? products[0] : null)
    ?? (commentText ? findProduct(commentText) ?? null : null);
  return { product, caption: info?.caption ?? '' };
}

// ---------------------------------------------------------------------------
// The shop's name = the connected Instagram account's name.
// ---------------------------------------------------------------------------
const NAME_KEY = 'account_display_name';

export function accountDisplayName(): string {
  return getSetting(NAME_KEY, '');
}

/** Read the connected account's name (profile name, else @username) and keep it. */
export async function refreshAccountName(token = resolveToken()): Promise<void> {
  if (!token) return;
  try {
    const res = await fetch(`${META_GRAPH_BASE}/me?${new URLSearchParams({ fields: 'username,name', access_token: token })}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return;
    const me = (await res.json()) as { username?: string; name?: string };
    const name = me.name?.trim() || (me.username ? `@${me.username}` : '');
    if (name) {
      setSetting(NAME_KEY, name);
      console.log(`[account] Shop name from Instagram: ${name}`);
    }
  } catch {
    // best effort: the store pack's name stays
  }
}
