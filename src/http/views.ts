/**
 * views.ts — DB rows → the JSON contract the React panel reads
 * (frontend/src/lib/data.ts). No business logic here.
 */
import { IG_ID, PAGE_ACCESS_TOKEN } from '../config.js';
import {
  commentCountForPost, getDb, getLastInbound, getLastOutboundAt, getSetting, getStore,
  type CommentRow, type ConversationRow, type MessageRow, type OrderRow, type ProductRow,
} from '../db.js';
import { resolveToken } from '../core/account.js';
import { tokenDaysLeft } from '../token-refresh.js';

export const CONNECTION_ID = 'conn-ig';

export function conversationView(row: ConversationRow) {
  const store = getStore();
  const lastInbound = getLastInbound(row.id);
  const lastOutboundAt = getLastOutboundAt(row.id);
  const unread = !!lastInbound && (!lastOutboundAt || new Date(lastInbound.created_at).getTime() > new Date(lastOutboundAt).getTime());
  return {
    id: row.id,
    connectionId: CONNECTION_ID,
    contactId: row.sender_id,
    contactName: row.contact_name,
    platform: 'instagram' as const,
    accountName: store.name,
    accountId: store.username ? `@${store.username}` : (store.ig_id ?? ''),
    kind: 'dm' as const,
    mode: row.mode as 'ai' | 'human' | 'paused',
    status: row.status as 'open' | 'closed',
    lastMessage: row.last_message,
    lastMessageAt: row.last_message_at,
    unread,
  };
}

export function messageView(row: MessageRow, conv: ConversationRow) {
  const store = getStore();
  return {
    id: String(row.id),
    externalMessageId: row.external_id,
    eventType: row.event_type,
    direction: row.direction as 'inbound' | 'outbound',
    contentType: row.content_type,
    text: row.text,
    authorType: row.author_type as 'customer' | 'ai' | 'human' | 'system',
    authorName: row.direction === 'outbound' ? store.name : (conv.contact_name ?? undefined),
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}

export function connectionView() {
  const store = getStore();
  const hasToken = !!resolveToken();
  const encrypted = store.token_encrypted === 1;
  // Token expiry: daysLeft is null when no expiry is on file (e.g. the
  // env-fallback demo token). An expired token is never "ready" — the
  // store must reconnect, auto-refresh cannot save it.
  const daysLeft = tokenDaysLeft(store);
  const expired = daysLeft !== null && daysLeft < 0;
  const ready = hasToken && !expired && (encrypted || !!PAGE_ACCESS_TOKEN);
  const messagesEnabled = getSetting('capability_messages', '1') === '1';
  const commentsEnabled = getSetting('capability_comments', '1') === '1';
  let readinessNote: string | null = null;
  if (!hasToken) readinessNote = 'Instagram is not connected yet — use Connect Instagram to link the store account.';
  else if (expired) readinessNote = 'Token expired — reconnect Instagram.';
  else if (!ready) readinessNote = 'Token stored unencrypted — set TOKEN_ENC_KEY and reconnect Instagram.';
  const lastOutbound = getDb().prepare("SELECT MAX(sent_at) AS t FROM messages WHERE direction = 'outbound'").get() as any;
  // Identity rule: the card shows the CONNECTED Instagram account, never
  // the seed. stores.username is the panel login name seeded as 'test_n8n'
  // — that is NOT the connected account. The OAuth callback saves the real
  // handle in ig_username; that is what the panel must show.
  const connectedHandle = store.ig_username ? `@${store.ig_username}` : null;
  return {
    id: CONNECTION_ID,
    platform: 'instagram' as const,
    externalAccountId: store.ig_id ?? IG_ID ?? '',
    externalAccountName: connectedHandle ?? (getSetting('account_display_name', '') || store.name),
    status: !hasToken ? ('pending' as const) : expired ? ('error' as const) : ('active' as const),
    ready,
    readinessNote,
    daysLeft,
    lastRefreshedAt: store.token_refreshed_at ?? null,
    connectedAt: store.created_at,
    lastSuccessAt: lastOutbound?.t ?? null,
    lastErrorAt: null,
    metadata: { username: connectedHandle, ig_id: store.ig_id ?? IG_ID ?? null },
    capabilities: [
      { capability: 'messages' as const, enabled: messagesEnabled, permissionStatus: hasToken ? ('available' as const) : ('pending_review' as const), available: messagesEnabled },
      { capability: 'comments' as const, enabled: commentsEnabled, permissionStatus: hasToken ? ('available' as const) : ('pending_review' as const), available: commentsEnabled },
    ],
  };
}

export function commentView(row: CommentRow) {
  const replies = JSON.parse(row.replies_json || '[]') as { author: string; text: string; at: string; ai: boolean }[];
  return {
    id: row.id,
    connectionId: CONNECTION_ID,
    platform: 'instagram' as const,
    contactName: row.username ?? '',
    text: row.text ?? '',
    status: row.status as 'new' | 'ai_replied' | 'human_replied' | 'private' | 'ignored',
    buyingIntent: row.buying_intent === 1,
    at: row.created_at,
    post: {
      name: row.post_name ?? (row.post_id ? `Post ${row.post_id}` : 'Post'),
      commentCount: row.post_id ? commentCountForPost(row.post_id) : 1,
      at: row.created_at,
    },
    replies,
    convertedConversationId: row.converted_conversation_id ?? undefined,
  };
}

export function orderView(row: OrderRow) {
  return {
    id: row.id,
    customer: row.customer,
    sender: row.sender,
    productId: row.product_id,
    productName: row.product_name,
    size: row.size,
    city: row.city,
    name: row.name,
    phone: row.phone,
    priceSar: row.price,
    price: row.price,
    currency: row.currency,
    status: row.status,
    payment: row.payment,
    createdAt: row.created_at,
  };
}

export function productView(row: ProductRow) {
  return {
    id: row.id,
    name: row.name,
    name_en: row.name_en,
    name_ar: row.name_ar,
    name_fr: row.name_fr,
    price: row.price,
    price_sar: row.currency === 'SAR' ? row.price : undefined,
    price_mad: row.currency === 'MAD' ? row.price : undefined,
    currency: row.currency,
    sizes: JSON.parse(row.sizes_json || '[]'),
    stock: JSON.parse(row.stock_json || '{}'),
    fabric_en: row.fabric_en,
    fabric_ar: row.fabric_ar,
  };
}
