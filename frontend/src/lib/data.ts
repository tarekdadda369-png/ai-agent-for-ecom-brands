/**
 * API client for the v2 panel.
 *
 * Same-origin /api, cookies on every call (fetch credentials: 'same-origin').
 * The browser talks only to our backend (never Postgres/Redis/n8n/Meta).
 *
 * NO FAKE DATA: when the API is unreachable or returns an error, every
 * fetch function below THROWS (or returns ok:false). Callers must show a
 * clear error / empty state with a retry button — never demo data.
 *
 * Demo data exists ONLY behind the explicit build flag VITE_DEMO_MODE=true,
 * and is badged "DEMO" everywhere it renders. Default build: no demo data.
 */

export type Platform = 'instagram' | 'messenger' | 'whatsapp' | 'facebook'
export type ConversationMode = 'ai' | 'human' | 'paused'
export type ConversationKind = 'dm' | 'comment_thread'
export type AuthorType = 'customer' | 'ai' | 'human' | 'system'

export const DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true'

export class ApiError extends Error {
  status: number
  constructor(status: number, message?: string) {
    super(message ?? `api_error_${status}`)
    this.status = status
  }
}

async function api(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, { credentials: 'same-origin', ...init })
  return res
}

async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await api(path, init)
  } catch {
    throw new ApiError(0, 'network_unreachable')
  }
  if (!res.ok) {
    let message: string | undefined
    try {
      const data = await res.json()
      message = typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : undefined
    } catch { /* non-JSON error body */ }
    throw new ApiError(res.status, message)
  }
  return (await res.json()) as T
}

export interface CapabilityView {
  capability: 'messages' | 'comments'
  enabled: boolean
  permissionStatus: 'available' | 'pending_review' | 'unavailable'
  available: boolean
}

export interface ConnectionView {
  id: string
  platform: Platform
  externalAccountId: string
  externalAccountName: string | null
  status: 'pending' | 'active' | 'disabled' | 'error'
  ready: boolean
  readinessNote: string | null
  connectedAt: string | null
  lastSuccessAt: string | null
  lastErrorAt: string | null
  /** Whole days until the Instagram token expires (null = unknown). */
  daysLeft: number | null
  /** ISO timestamp of the last token renewal (null = never / unknown). */
  lastRefreshedAt: string | null
  metadata: Record<string, unknown>
  capabilities: CapabilityView[]
}

export interface ConversationView {
  id: string
  connectionId: string
  contactId: string
  contactName: string | null
  platform: Platform
  accountName: string | null
  accountId: string
  kind: ConversationKind
  mode: ConversationMode
  status: 'open' | 'closed'
  lastMessage: string | null
  lastMessageAt: string | null
}

export interface MessageView {
  id: string
  externalMessageId: string | null
  eventType: string
  direction: 'inbound' | 'outbound'
  contentType: string
  text: string | null
  authorType: AuthorType
  authorName?: string
  sentAt: string | null
  createdAt: string
}

export type DataSource = 'live' | 'demo'

export interface Snapshot {
  source: DataSource
  connections: ConnectionView[]
  conversations: (ConversationView & { unread?: boolean })[]
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

export interface Me {
  userName: string | null
  userEmail: string | null
  workspaceName: string | null
  role: string | null
}

export async function fetchMe(signal?: AbortSignal): Promise<Me> {
  const data = await apiJson<Record<string, unknown>>('/api/auth/me', { signal })
  const user = (data.user ?? data) as Record<string, unknown>
  const workspace = data.workspace as Record<string, unknown> | string | undefined
  return {
    userName:
      (typeof user.name === 'string' && user.name) ||
      (typeof data.userName === 'string' && data.userName) ||
      (typeof data.name === 'string' && data.name) ||
      null,
    userEmail:
      (typeof user.email === 'string' && user.email) ||
      (typeof data.userEmail === 'string' && data.userEmail) ||
      (typeof data.email === 'string' && data.email) ||
      null,
    workspaceName:
      (typeof workspace === 'string' && workspace) ||
      (typeof workspace === 'object' && workspace !== null && typeof workspace.name === 'string' && workspace.name) ||
      (typeof data.workspaceName === 'string' && data.workspaceName) ||
      (typeof data.storeName === 'string' && data.storeName) ||
      (typeof data.store === 'string' && data.store) ||
      null,
    role:
      (typeof user.role === 'string' && user.role) ||
      (typeof data.role === 'string' && data.role) ||
      null,
  }
}

export async function login(password: string): Promise<void> {
  await apiJson('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
}

export async function logout(): Promise<void> {
  try {
    await apiJson('/api/auth/logout', { method: 'POST' })
  } catch {
    // Logout is best-effort: the session cookie is cleared server-side when
    // reachable; the client clears its own state regardless.
  }
}

/* ------------------------------------------------------------------ */
/* Conversations + connections                                         */
/* ------------------------------------------------------------------ */

/**
 * NOTE: GET /api/conversations/:id live-syncs the thread from Meta before
 * returning it, so it can take a moment longer than a pure local read.
 * Callers must keep their loading state until it resolves.
 */
export async function fetchSnapshot(signal?: AbortSignal): Promise<Snapshot> {
  if (DEMO_MODE) return { ...DEMO_SNAPSHOT }
  const [conversationsRes, connectionsRes] = await Promise.all([
    apiJson<{ conversations: ConversationView[] }>('/api/conversations', { signal }),
    apiJson<{ connections: ConnectionView[] }>('/api/connections', { signal }),
  ])
  const conversations = conversationsRes.conversations
  const connections = connectionsRes.connections
  if (!Array.isArray(conversations) || !Array.isArray(connections)) throw new ApiError(0, 'api_shape')
  const withReadiness = connections.map((x) => ({
    ...x,
    ready: x.ready ?? x.status === 'active',
    readinessNote: x.readinessNote ?? null,
    daysLeft: x.daysLeft ?? null,
    lastRefreshedAt: x.lastRefreshedAt ?? null,
  }))
  return { source: 'live', connections: withReadiness, conversations }
}

export async function fetchConnections(signal?: AbortSignal): Promise<ConnectionView[]> {
  if (DEMO_MODE) return DEMO_SNAPSHOT.connections.map((x) => ({ ...x }))
  const data = await apiJson<{ connections: ConnectionView[] }>('/api/connections', { signal })
  if (!Array.isArray(data.connections)) throw new ApiError(0, 'api_shape')
  return data.connections.map((x) => ({
    ...x,
    ready: x.ready ?? x.status === 'active',
    readinessNote: x.readinessNote ?? null,
    daysLeft: x.daysLeft ?? null,
    lastRefreshedAt: x.lastRefreshedAt ?? null,
  }))
}

export async function fetchMessages(
  conversationId: string,
  signal?: AbortSignal,
): Promise<{ conversation: ConversationView; messages: MessageView[] }> {
  if (DEMO_MODE) {
    const conversation = DEMO_SNAPSHOT.conversations.find((c) => c.id === conversationId)
    if (!conversation) throw new ApiError(404, 'not_found')
    return { conversation, messages: DEMO_THREADS[conversationId] ?? [] }
  }
  const data = await apiJson<{ conversation: ConversationView; messages: MessageView[] }>(
    `/api/conversations/${conversationId}`,
    { signal },
  )
  if (!data.conversation || !Array.isArray(data.messages)) throw new ApiError(0, 'api_shape')
  return data
}

export async function setConversationMode(conversationId: string, mode: ConversationMode): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api(`/api/conversations/${conversationId}/mode`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    })
    return res.ok
  } catch {
    return false
  }
}

export interface SendMessageResult {
  ok: boolean
  message?: MessageView
  error?: string
}

/** Sends a human reply. The message is shown only when the API confirms it. */
export async function sendMessage(conversationId: string, text: string): Promise<SendMessageResult> {
  if (DEMO_MODE) {
    const now = new Date().toISOString()
    return {
      ok: true,
      message: {
        id: `demo-${Date.now()}`, externalMessageId: null, eventType: 'message',
        direction: 'outbound', contentType: 'text', text, authorType: 'human',
        sentAt: now, createdAt: now,
      },
    }
  }
  try {
    const res = await api(`/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
    if (!res.ok) {
      let error: string | undefined
      try {
        const data = await res.json()
        error = typeof data?.error === 'string' ? data.error : typeof data?.message === 'string' ? data.message : undefined
      } catch { /* ignore */ }
      return { ok: false, error: error ?? `send_failed_${res.status}` }
    }
    let message: MessageView | undefined
    try {
      const data = await res.json()
      message = (data.message ?? data) as MessageView
      if (!message || typeof message.text !== 'string') message = undefined
    } catch { /* empty body: synthesize from the confirmed send */ }
    if (!message) {
      const now = new Date().toISOString()
      message = {
        id: `sent-${Date.now()}`, externalMessageId: null, eventType: 'message',
        direction: 'outbound', contentType: 'text', text, authorType: 'human',
        sentAt: now, createdAt: now,
      }
    }
    return { ok: true, message }
  } catch {
    return { ok: false, error: 'network_unreachable' }
  }
}

/**
 * Generic contact panel data (right side of a conversation).
 * NOTE (API contract): GET /api/conversations/:id/contact -> ContactSummary
 */
export interface ContactSummary {
  name: string
  platform: Platform
  connectedAccount: string
  lastActivity: string | null
  assignedOperator: string | null
  status: 'open' | 'closed'
  customFields: { label: string; value: string }[]
  notes: { author: string; text: string; at: string }[]
}

export async function fetchContact(conversationId: string, signal?: AbortSignal): Promise<ContactSummary | null> {
  if (DEMO_MODE) return DEMO_CONTACTS[conversationId] ?? null
  try {
    const data = await apiJson<ContactSummary | { contact: ContactSummary }>(
      `/api/conversations/${conversationId}/contact`,
      { signal },
    )
    const contact = (data as { contact?: ContactSummary }).contact ?? (data as ContactSummary)
    if (!contact || typeof contact.name !== 'string') return null
    return {
      ...contact,
      customFields: Array.isArray(contact.customFields) ? contact.customFields : [],
      notes: Array.isArray(contact.notes) ? contact.notes : [],
    }
  } catch {
    // No contact endpoint / no data: the panel shows its neutral empty state.
    return null
  }
}

export async function startMetaOAuth(platform: Platform): Promise<string> {
  const data = await apiJson<{ authorizationUrl: string }>(`/auth/meta/${platform}/start?format=json`)
  if (typeof data.authorizationUrl !== 'string' || !data.authorizationUrl) {
    throw new ApiError(0, 'no_authorization_url')
  }
  return data.authorizationUrl
}

/* ------------------------------------------------------------------ */
/* Comments                                                            */
/* ------------------------------------------------------------------ */

export type CommentStatus =
  | 'new'
  | 'ai_replied'
  | 'human_replied'
  | 'private'
  | 'ignored'

export interface CommentView {
  id: string
  connectionId: string
  platform: 'instagram' | 'messenger' | 'facebook'
  contactName: string
  text: string
  status: CommentStatus
  buyingIntent: boolean
  at: string
  post: { name: string; commentCount: number; at: string }
  replies: { author: string; text: string; at: string; ai: boolean }[]
  convertedConversationId?: string
}

export async function fetchComments(signal?: AbortSignal): Promise<CommentView[]> {
  if (DEMO_MODE) return DEMO_COMMENTS.map((x) => ({ ...x }))
  const data = await apiJson<{ comments: CommentView[] }>('/api/comments', { signal })
  if (!Array.isArray(data.comments)) throw new ApiError(0, 'api_shape')
  return data.comments
}

export async function replyToComment(connectionId: string, commentId: string, message: string): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api(`/api/connections/${connectionId}/comments/${commentId}/replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message }),
    })
    return res.ok
  } catch {
    return false
  }
}

export async function setConnectionCapability(
  connectionId: string,
  capability: 'messages' | 'comments',
  enabled: boolean,
): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api(`/api/connections/${connectionId}/capability`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ capability, enabled }),
    })
    return res.ok
  } catch {
    return false
  }
}

export type RefreshTokenResult =
  | { ok: true; expiresAt: string; daysLeft: number }
  | { ok: false; error: string; message?: string }

/** Manual token renewal ("Refresh now" on the Connections page).
 * Returns the outcome — never throws for a known server error, so the
 * caller can show the right message (too soon / expired / failed). */
export async function refreshConnectionToken(connectionId: string): Promise<RefreshTokenResult> {
  if (DEMO_MODE) return { ok: true, expiresAt: new Date(Date.now() + 60 * 86400000).toISOString(), daysLeft: 60 }
  try {
    const data = await apiJson<{ ok: boolean; expiresAt?: string; daysLeft?: number; error?: string; message?: string }>(
      `/api/connections/${connectionId}/refresh-token`,
      { method: 'POST' },
    )
    if (data.ok && data.expiresAt && typeof data.daysLeft === 'number') {
      return { ok: true, expiresAt: data.expiresAt, daysLeft: data.daysLeft }
    }
    return { ok: false, error: typeof data.error === 'string' ? data.error : 'refresh_failed', message: data.message }
  } catch (err) {
    if (err instanceof ApiError) {
      return { ok: false, error: err.message || 'refresh_failed' }
    }
    return { ok: false, error: 'refresh_failed' }
  }
}

/* ------------------------------------------------------------------ */
/* Sources de données                                                  */
/* ------------------------------------------------------------------ */

export type SourceType = 'google_sheets' | 'file' | 'local_bridge' | 'cloud_api' | 'documents' | 'delivery'

export type SourceState =
  | 'connected'
  | 'ready'
  | 'processing'
  | 'syncing'
  | 'needs_setup'
  | 'attention'
  | 'offline'
  | 'error'

export interface SourceView {
  id: string
  type: SourceType
  name: string
  state: SourceState
  detail: string | null
  lastSync: string | null
  recordsSynced: number | null
  actionNeeded: string | null
  connectorOnline?: boolean
  fileName?: string | null
  comingSoon?: boolean
}

export async function fetchSources(signal?: AbortSignal): Promise<SourceView[]> {
  if (DEMO_MODE) return DEMO_SOURCES.map((x) => ({ ...x }))
  const data = await apiJson<{ sources: SourceView[] }>('/api/sources', { signal })
  if (!Array.isArray(data.sources)) throw new ApiError(0, 'api_shape')
  return data.sources
}

/* ------------------------------------------------------------------ */
/* Home: stats, orders, agent control                                  */
/* ------------------------------------------------------------------ */

export type OrderStatus =
  | 'new' | 'confirmed' | 'shipped' | 'delivered'
  | 'cancelled' | 'refused' | 'needs_review' | 'needs_human' | 'abandoned'

/** One order as /api/stats returns it (the DB row, camelCased). */
export interface OrderView {
  id: string
  /** Instagram sender id — also the conversation id. */
  sender: string | null
  name: string | null
  phone: string | null
  city: string | null
  size: string | null
  productName: string | null
  price: number | null
  currency: string
  status: OrderStatus | string
  createdAt: string | null
}

export interface HumanQueueItem {
  id: string
  type: string
  /** Instagram sender id — also the conversation id. */
  sender: string | null
  username: string | null
  text: string | null
  reason: string | null
  createdAt: string | null
}

export type ActivityType = 'order' | 'comment' | 'dm' | 'human'

export interface ActivityItem {
  type: ActivityType | string
  ts: string
  /** Who: customer name, @username or sender id. */
  actor: string
  /** What: product (+size), comment text or flag reason. */
  subject: string
  amount: number | null
  currency: string | null
  status: string | null
  /** Conversation id to open, when there is one. */
  ref: string | null
}

export interface DailyPoint {
  /** YYYY-MM-DD (UTC) */
  day: string
  orders: number
  revenue: number
}

export interface StatsView {
  commentsHandled: number
  dmsStarted: number
  ordersTaken: number
  revenue: { currency: string; total: number }[]
  funnel: { comments: number; dms: number; orders: number; dmRate: number; orderRate: number }
  openHuman: number
  orders: OrderView[]
  humanQueue: HumanQueueItem[]
  activity: ActivityItem[]
  daily: DailyPoint[]
  agentRunning: boolean
  testMode: boolean
  currency: string
  storeName: string
  /** Replies sent so far: answered by rules (free) vs by the AI model. */
  replies: { rules: number; ai: number } | null
}

/** Period filter for the dashboard: last N days, or null = all time. */
export type Period = 7 | 30 | null

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const strOrNull = (v: unknown) => (typeof v === 'string' && v ? v : null)

function toOrder(raw: Record<string, unknown>): OrderView {
  return {
    id: String(raw.id ?? ''),
    sender: strOrNull(raw.sender),
    name: strOrNull(raw.name) ?? strOrNull(raw.customer),
    phone: strOrNull(raw.phone),
    city: strOrNull(raw.city),
    size: strOrNull(raw.size),
    productName: strOrNull(raw.productName),
    price: typeof raw.price === 'number' ? raw.price : null,
    currency: strOrNull(raw.currency) ?? 'SAR',
    status: strOrNull(raw.status) ?? 'new',
    createdAt: strOrNull(raw.createdAt),
  }
}

function toHuman(raw: Record<string, unknown>): HumanQueueItem {
  return {
    id: String(raw.id ?? ''),
    type: strOrNull(raw.type) ?? 'dm',
    sender: strOrNull(raw.sender),
    username: strOrNull(raw.username),
    text: strOrNull(raw.text),
    reason: strOrNull(raw.reason),
    createdAt: strOrNull(raw.createdAt),
  }
}

const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : [])

export async function fetchStats(period: Period, signal?: AbortSignal): Promise<StatsView> {
  if (DEMO_MODE) {
    return {
      commentsHandled: 12, dmsStarted: 9, ordersTaken: 5, revenue: [{ currency: 'SAR', total: 3100 }],
      funnel: { comments: 12, dms: 9, orders: 5, dmRate: 75, orderRate: 56 }, openHuman: 0,
      orders: [], humanQueue: [], activity: [], daily: [], agentRunning: true, testMode: true,
      currency: 'SAR', storeName: 'Demo', replies: null,
    }
  }
  const data = await apiJson<Record<string, unknown>>(`/api/stats${period ? `?days=${period}` : ''}`, { signal })
  const s = (data.stats ?? {}) as Record<string, unknown>
  const f = (s.funnel ?? {}) as Record<string, unknown>
  const llm = data.llm as Record<string, unknown> | undefined
  return {
    commentsHandled: num(s.commentsHandled),
    dmsStarted: num(s.dmsStarted),
    ordersTaken: num(s.ordersTaken),
    revenue: list(s.revenue).map((r) => ({ currency: String(r.currency ?? ''), total: num(r.total) })),
    funnel: {
      comments: num(f.comments), dms: num(f.dms), orders: num(f.orders),
      dmRate: num(f.dmRate), orderRate: num(f.orderRate),
    },
    openHuman: num(s.openHuman),
    orders: list(data.orders).map(toOrder),
    humanQueue: list(data.humanQueue).map(toHuman),
    activity: list(data.activity).map((a) => ({
      type: String(a.type ?? ''),
      ts: String(a.ts ?? ''),
      actor: String(a.actor ?? ''),
      subject: String(a.subject ?? ''),
      amount: typeof a.amount === 'number' ? a.amount : null,
      currency: strOrNull(a.currency),
      status: strOrNull(a.status),
      ref: strOrNull(a.ref),
    })),
    daily: list(data.daily).map((d) => ({ day: String(d.day ?? ''), orders: num(d.orders), revenue: num(d.revenue) })),
    agentRunning: data.agentStopped !== true,
    testMode: data.testMode === true,
    currency: strOrNull(data.currency) ?? 'SAR',
    storeName: strOrNull(data.storeName) ?? '',
    replies: llm ? { rules: num(llm.rules_answered), ai: num(llm.llm_answered) } : null,
  }
}

export async function updateOrderStatus(id: string, status: OrderStatus): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api(`/api/orders/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    })
    return res.ok
  } catch {
    return false
  }
}

export async function resolveHuman(id: string): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api(`/api/human/${encodeURIComponent(id)}/resolve`, { method: 'POST' })
    return res.ok
  } catch {
    return false
  }
}

export async function setAgentRunning(running: boolean): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api(running ? '/api/agent/start' : '/api/agent/stop', { method: 'POST' })
    return res.ok
  } catch {
    return false
  }
}

export async function fetchTestMode(signal?: AbortSignal): Promise<boolean> {
  if (DEMO_MODE) return true
  const data = await apiJson<{ testMode?: boolean; enabled?: boolean }>('/api/agent/test-mode', { signal })
  return data.testMode ?? data.enabled ?? false
}

export async function setTestMode(enabled: boolean): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api('/api/agent/test-mode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ testMode: enabled, enabled }),
    })
    return res.ok
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* Products + store info                                               */
/* ------------------------------------------------------------------ */

export interface ProductView {
  id: string
  name: string
  price: number
  currency: string
  sizes: string[]
  stock: number | null
}

function normalizeProduct(raw: Record<string, unknown>, index: number): ProductView {
  const sizesRaw = raw.sizes
  const sizes = Array.isArray(sizesRaw)
    ? sizesRaw.map(String)
    : typeof sizesRaw === 'string'
      ? sizesRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : []
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `product-${index}`,
    name: typeof raw.name === 'string' ? raw.name : '',
    price: typeof raw.price === 'number' ? raw.price : Number(raw.price ?? 0) || 0,
    currency: typeof raw.currency === 'string' && raw.currency ? raw.currency : 'SAR',
    sizes,
    // Stock may be a plain number (total) or a per-size object (seeded data).
    // The table edits a single total, so sum per-size stock into one number.
    stock:
      typeof raw.stock === 'number'
        ? raw.stock
        : raw.stock && typeof raw.stock === 'object'
          ? Object.values(raw.stock as Record<string, unknown>).reduce<number>(
              (sum, v) => sum + (typeof v === 'number' ? v : 0),
              0,
            )
          : raw.stock == null
            ? null
            : Number(raw.stock) || null,
  }
}

export async function fetchProducts(signal?: AbortSignal): Promise<ProductView[]> {
  if (DEMO_MODE) return []
  const data = await apiJson<{ products: Record<string, unknown>[] } | Record<string, unknown>[]>('/api/products', { signal })
  const list = Array.isArray(data) ? data : data.products
  if (!Array.isArray(list)) throw new ApiError(0, 'api_shape')
  return list.map((p, i) => normalizeProduct(p as Record<string, unknown>, i))
}

export async function saveProducts(products: ProductView[]): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api('/api/products', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ products }),
    })
    return res.ok
  } catch {
    return false
  }
}

export interface StoreInfo {
  /** ISO country code (SA, AE, MA, …) — drives phone validation, currency and city hints. */
  country: string
  /** ISO currency code (SAR, AED, MAD, …). */
  currency: string
  /** Store name the agent introduces itself with. */
  name: string
  delivery: string
  returns: string
  payment: string
  hours: string
  about: string
}

const EMPTY_STORE_INFO: StoreInfo = { country: '', currency: '', name: '', delivery: '', returns: '', payment: '', hours: '', about: '' }

export async function fetchStoreInfo(signal?: AbortSignal): Promise<StoreInfo> {
  if (DEMO_MODE) return { ...EMPTY_STORE_INFO }
  const data = await apiJson<Record<string, unknown>>('/api/store-info', { signal })
  const info = (data.storeInfo ?? data) as Record<string, unknown>
  if (!info || typeof info !== 'object') throw new ApiError(0, 'api_shape')
  const str = (v: unknown) => (typeof v === 'string' ? v : '')
  return {
    country: str(info.country).toUpperCase(),
    currency: str(info.currency).toUpperCase(),
    name: str(info.name ?? info.storeName),
    delivery: str(info.delivery),
    returns: str(info.returns ?? info.returnPolicy),
    payment: str(info.payment),
    hours: str(info.hours),
    about: str(info.about),
  }
}

export async function saveStoreInfo(info: StoreInfo): Promise<boolean> {
  if (DEMO_MODE) return true
  try {
    const res = await api('/api/store-info', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(info),
    })
    return res.ok
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ */
/* Demo dataset — ONLY rendered when VITE_DEMO_MODE=true.              */
/* Kept so the UI can be reviewed without a backend; never used by     */
/* default. Every demo render is badged "DEMO".                        */
/* ------------------------------------------------------------------ */

const t = (h: number, m: number) => `2026-09-08T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`

export const DEMO_SNAPSHOT: Snapshot = {
  source: 'demo',
  connections: [
    {
      id: 'conn-ig', platform: 'instagram', externalAccountId: '17841400000000001',
      externalAccountName: 'Cuisine Plus Dz', status: 'active', connectedAt: t(8, 2),
      ready: true, readinessNote: null, daysLeft: 45, lastRefreshedAt: t(8, 2),
      lastSuccessAt: t(9, 40), lastErrorAt: null, metadata: { username: '@cuisine.plus.dz' },
      capabilities: [
        { capability: 'messages', enabled: true, permissionStatus: 'available', available: true },
        { capability: 'comments', enabled: true, permissionStatus: 'available', available: true },
      ],
    },
    {
      id: 'conn-ms', platform: 'messenger', externalAccountId: '100000000000002',
      externalAccountName: 'Cuisine Plus', status: 'active', connectedAt: t(8, 5),
      ready: true, readinessNote: null, daysLeft: null, lastRefreshedAt: null,
      lastSuccessAt: t(9, 12), lastErrorAt: null, metadata: { username: 'cuisineplus.dz' },
      capabilities: [
        { capability: 'messages', enabled: true, permissionStatus: 'available', available: true },
        { capability: 'comments', enabled: false, permissionStatus: 'pending_review', available: false },
      ],
    },
    {
      id: 'conn-wa', platform: 'whatsapp', externalAccountId: '213000000003',
      externalAccountName: '+213 555 00 00 00', status: 'active', connectedAt: t(8, 9),
      ready: false, readinessNote: 'Enregistrement du numéro en attente de validation',
      daysLeft: null, lastRefreshedAt: null,
      lastSuccessAt: t(9, 31), lastErrorAt: null, metadata: { display_phone_number: '+213 555 00 00 00' },
      capabilities: [{ capability: 'messages', enabled: true, permissionStatus: 'available', available: true }],
    },
  ],
  conversations: [
    { id: 'c1', connectionId: 'conn-ig', contactId: 'p1', contactName: 'Ahmed B.', platform: 'instagram', accountName: 'Cuisine Plus Dz', accountId: '@cuisine.plus.dz', kind: 'dm', mode: 'human', status: 'open', lastMessage: 'ان شاء الله نبعث لكم المقاسات هذي الليلة', lastMessageAt: t(9, 42) },
    { id: 'c2', connectionId: 'conn-wa', contactId: 'p2', contactName: 'Yasmine K.', platform: 'whatsapp', accountName: '+213 555 00 00 00', accountId: '213000000003', kind: 'dm', mode: 'ai', status: 'open', lastMessage: 'سلام، بغيت نسول شحال الثمن للمتر؟', lastMessageAt: t(9, 31), unread: true },
    { id: 'c3', connectionId: 'conn-ig', contactId: 'p3', contactName: 'Karim M.', platform: 'instagram', accountName: 'Cuisine Plus Dz', accountId: '@cuisine.plus.dz', kind: 'dm', mode: 'ai', status: 'open', lastMessage: 'Est-ce que vous installez à Oran ?', lastMessageAt: t(9, 12), unread: true },
    { id: 'c4', connectionId: 'conn-ms', contactId: 'p4', contactName: 'Sofiane T.', platform: 'messenger', accountName: 'Cuisine Plus', accountId: '100000000000002', kind: 'dm', mode: 'human', status: 'open', lastMessage: "Merci, j'attends le devis", lastMessageAt: t(8, 47) },
    { id: 'c5', connectionId: 'conn-ig', contactId: 'p5', contactName: 'Nadia L.', platform: 'instagram', accountName: 'Cuisine Plus Dz', accountId: '@cuisine.plus.dz', kind: 'dm', mode: 'ai', status: 'open', lastMessage: 'نقدر نبعث لكم تصاور للمطبخ تاعي؟', lastMessageAt: t(8, 20), unread: true },
    { id: 'c6', connectionId: 'conn-wa', contactId: 'p6', contactName: 'Rachid D.', platform: 'whatsapp', accountName: '+213 555 00 00 00', accountId: '213000000003', kind: 'dm', mode: 'paused', status: 'open', lastMessage: 'Le showroom est ouvert samedi ?', lastMessageAt: t(7, 40) },
    { id: 'c7', connectionId: 'conn-ig', contactId: 'p7', contactName: 'Lina H.', platform: 'instagram', accountName: 'Cuisine Plus Dz', accountId: '@cuisine.plus.dz', kind: 'dm', mode: 'ai', status: 'open', lastMessage: 'Bonjour, quel matériau recommandez-vous ?', lastMessageAt: t(7, 15) },
    { id: 'c8', connectionId: 'conn-ig', contactId: 'p8', contactName: 'Meriem K.', platform: 'instagram', accountName: 'Cuisine Plus Dz', accountId: '@cuisine.plus.dz', kind: 'comment_thread', mode: 'ai', status: 'open', lastMessage: 'ويد؟ عندي مطبخ 2.8 متر', lastMessageAt: t(10, 5) },
  ],
}

export const DEMO_THREADS: Record<string, MessageView[]> = {
  c1: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: "Salam, c'est combien pour une cuisine de 3 mètres ?", authorType: 'customer', sentAt: t(14, 2), createdAt: t(14, 2) },
    { id: 'm2', externalMessageId: null, eventType: 'message', direction: 'outbound', contentType: 'text', text: 'Salam Ahmed ! Le prix dépend du matériau et de la configuration. Pouvez-vous me donner les dimensions de votre cuisine et le style souhaité — moderne ou classique ?', authorType: 'ai', authorName: 'Cuisine Plus', sentAt: t(14, 2), createdAt: t(14, 2) },
    { id: 'm3', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'عصري. تقريبا 3.2 متر على 2.7 متر، أنا في البليدة', authorType: 'customer', sentAt: t(14, 9), createdAt: t(14, 9) },
    { id: 'm4', externalMessageId: null, eventType: 'message', direction: 'outbound', contentType: 'text', text: 'Parfait, merci ! Dernière chose — avez-vous des photos de votre cuisine actuelle et un budget approximatif ? Un spécialiste vous préparera ensuite un devis précis.', authorType: 'ai', authorName: 'Cuisine Plus', sentAt: t(14, 10), createdAt: t(14, 10) },
    { id: 'm5', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'ان شاء الله نبعث لكم المقاسات هذي الليلة', authorType: 'customer', sentAt: t(9, 42), createdAt: t(9, 42) },
  ],
  c2: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'سلام، بغيت نسول شحال الثمن للمتر؟', authorType: 'customer', sentAt: t(9, 30), createdAt: t(9, 30) },
    { id: 'm2', externalMessageId: null, eventType: 'message', direction: 'outbound', contentType: 'text', text: 'Salam Yasmine ! Le prix au mètre dépend du matériau choisi — moderne, plus, ou prestige. Quelle est la surface de votre cuisine ?', authorType: 'ai', authorName: 'Cuisine Plus', sentAt: t(9, 31), createdAt: t(9, 31) },
  ],
  c3: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'Est-ce que vous installez à Oran ?', authorType: 'customer', sentAt: t(9, 11), createdAt: t(9, 11) },
    { id: 'm2', externalMessageId: null, eventType: 'message', direction: 'outbound', contentType: 'text', text: "Bonjour Karim ! Oui, nous installons dans tout le nord du pays. Quelle est votre commune exacte pour confirmer l'intervention ?", authorType: 'ai', authorName: 'Cuisine Plus', sentAt: t(9, 12), createdAt: t(9, 12) },
  ],
  c4: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'outbound', contentType: 'text', text: 'Bonjour Sofiane, voici votre devis détaillé pour la cuisine en chêne massif.', authorType: 'human', authorName: 'Sarah Benali', sentAt: t(8, 40), createdAt: t(8, 40) },
    { id: 'm2', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: "Merci, j'attends le devis", authorType: 'customer', sentAt: t(8, 47), createdAt: t(8, 47) },
  ],
  c5: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'نقدر نبعث لكم تصاور للمطبخ تاعي؟', authorType: 'customer', sentAt: t(8, 20), createdAt: t(8, 20) },
  ],
  c6: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'Le showroom est ouvert samedi ?', authorType: 'customer', sentAt: t(7, 39), createdAt: t(7, 39) },
  ],
  c7: [
    { id: 'm1', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'Bonjour, quel matériau recommandez-vous ?', authorType: 'customer', sentAt: t(7, 14), createdAt: t(7, 14) },
    { id: 'm2', externalMessageId: null, eventType: 'message', direction: 'outbound', contentType: 'text', text: 'Bonjour Lina ! Le laqué brillant reste notre best-seller pour les cuisines modernes ; le thermoplastique est plus économique. Quel style préférez-vous ?', authorType: 'ai', authorName: 'Cuisine Plus', sentAt: t(7, 15), createdAt: t(7, 15) },
  ],
  c8: [
    { id: 'm1', externalMessageId: null, eventType: 'comment', direction: 'inbound', contentType: 'text', text: 'تبارك الله على هذي المطبخ! شحال الثمن؟', authorType: 'customer', sentAt: t(10, 3), createdAt: t(10, 3) },
    { id: 'm2', externalMessageId: null, eventType: 'comment_reply', direction: 'outbound', contentType: 'text', text: 'شكراً مريم! الثمن يعتمد على المقاسات والمواد. أرسلنا لكم رسالة خاصة للمزيد من التفاصيل.', authorType: 'ai', authorName: 'Cuisine Plus', sentAt: t(10, 3), createdAt: t(10, 3) },
    { id: 'm3', externalMessageId: null, eventType: 'system', direction: 'outbound', contentType: 'text', text: 'Commentaire converti en conversation privée.', authorType: 'system', sentAt: t(10, 4), createdAt: t(10, 4) },
    { id: 'm4', externalMessageId: null, eventType: 'message', direction: 'inbound', contentType: 'text', text: 'ويد؟ عندي مطبخ 2.8 متر', authorType: 'customer', sentAt: t(10, 5), createdAt: t(10, 5) },
  ],
}

export const DEMO_CONTACTS: Record<string, ContactSummary> = {
  c1: {
    name: 'Ahmed B.',
    platform: 'instagram',
    connectedAccount: 'Cuisine Plus Dz · @cuisine.plus.dz',
    lastActivity: t(9, 42),
    assignedOperator: 'Sarah B.',
    status: 'open',
    customFields: [],
    notes: [
      { author: 'Sarah B.', text: 'Répond surtout en soirée. Préfère les messages courts et directs.', at: 'hier 18:40' },
    ],
  },
  c2: {
    name: 'Yasmine K.', platform: 'whatsapp', connectedAccount: '+213 555 00 00 00',
    lastActivity: t(9, 31), assignedOperator: null, status: 'open', customFields: [], notes: [],
  },
  c3: {
    name: 'Karim M.', platform: 'instagram', connectedAccount: 'Cuisine Plus Dz · @cuisine.plus.dz',
    lastActivity: t(9, 12), assignedOperator: null, status: 'open', customFields: [], notes: [],
  },
  c4: {
    name: 'Sofiane T.', platform: 'messenger', connectedAccount: 'Cuisine Plus',
    lastActivity: t(8, 47), assignedOperator: 'Sarah B.', status: 'open', customFields: [], notes: [],
  },
  c5: {
    name: 'Nadia L.', platform: 'instagram', connectedAccount: 'Cuisine Plus Dz · @cuisine.plus.dz',
    lastActivity: t(8, 20), assignedOperator: null, status: 'open', customFields: [], notes: [],
  },
  c6: {
    name: 'Rachid D.', platform: 'whatsapp', connectedAccount: '+213 555 00 00 00',
    lastActivity: t(7, 40), assignedOperator: null, status: 'open', customFields: [], notes: [],
  },
  c7: {
    name: 'Lina H.', platform: 'instagram', connectedAccount: 'Cuisine Plus Dz · @cuisine.plus.dz',
    lastActivity: t(7, 15), assignedOperator: null, status: 'open', customFields: [], notes: [],
  },
  c8: {
    name: 'Meriem K.', platform: 'instagram', connectedAccount: 'Cuisine Plus Dz · @cuisine.plus.dz',
    lastActivity: t(10, 5), assignedOperator: null, status: 'open', customFields: [],
    notes: [
      { author: 'Système', text: "Commentaire public passé en conversation privée par l'automatisation.", at: '10:03' },
    ],
  },
}

const c = (
  id: string, connectionId: string, platform: 'instagram' | 'messenger' | 'facebook', contactName: string,
  text: string, status: CommentStatus, buyingIntent: boolean, at: string,
  post: CommentView['post'], replies: CommentView['replies'], convertedConversationId?: string,
): CommentView => ({ id, connectionId, platform, contactName, text, status, buyingIntent, at, post, replies, convertedConversationId })

export const DEMO_COMMENTS: CommentView[] = [
  c('k1', 'conn-ig', 'instagram', 'Meriem K.', 'تبارك الله على هذي المطبخ! شحال الثمن؟', 'private', true, '2026-09-09T10:03:00',
    { name: 'Cuisine laquée', commentCount: 43, at: 'il y a 2 jours' },
    [{ author: 'Cuisine Plus', text: 'شكراً مريم! الثمن يعتمد على المقاسات والمواد. أرسلنا لكم رسالة خاصة.', at: '10:03', ai: true }], 'c8'),
  c('k2', 'conn-ig', 'instagram', 'Karim M.', "C'est combien cette cuisine ?", 'ai_replied', true, '2026-09-09T09:47:00',
    { name: 'Cuisine laquée', commentCount: 43, at: 'il y a 2 jours' },
    [{ author: 'Cuisine Plus', text: 'Merci Karim ! Le prix dépend du matériau et des dimensions — nous vous envoyons les détails en message privé.', at: '09:47', ai: true }]),
  c('k3', 'conn-ms', 'facebook', 'Yacine B.', 'Combien pour 3 mètres ? Livraison Batna ?', 'ai_replied', true, '2026-09-09T09:20:00',
    { name: 'Promo été — Mé Plus', commentCount: 12, at: 'il y a 5 jours' },
    [{ author: 'Cuisine Plus', text: 'Bonjour Yacine ! Pour 3 mètres comptez à partir de 180 000 DA selon le matériau. La livraison à Batna est assurée — nous continuons en message privé.', at: '09:20', ai: true }]),
  c('k4', 'conn-ig', 'instagram', 'Nadia L.', 'Le prix ??', 'new', true, '2026-09-09T08:55:00',
    { name: 'Îlot central bois', commentCount: 8, at: 'il y a 4 jours' }, []),
  c('k5', 'conn-ms', 'facebook', 'Sofiane T.', 'Vous livrez à Constantine ?', 'human_replied', true, '2026-09-09T08:12:00',
    { name: 'Chêne massif', commentCount: 21, at: 'il y a 6 jours' },
    [{ author: 'Sarah B.', text: 'Bonjour Sofiane ! Oui, la livraison est assurée à Constantine. Nous vous envoyons les détails en message privé.', at: '08:14', ai: false }]),
  c('k6', 'conn-ig', 'instagram', 'Lina H.', 'Très beau travail, bravo à toute l’équipe', 'ignored', false, '2026-09-09T07:40:00',
    { name: 'Cuisine laquée', commentCount: 43, at: 'il y a 2 jours' },
    [{ author: 'Cuisine Plus', text: 'Merci beaucoup Lina ! À très vite sur notre page.', at: '07:41', ai: true }]),
]

const day = (d: number, h: number, m: number) =>
  `2026-09-${String(d).padStart(2, '0')}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`

export const DEMO_SOURCES: SourceView[] = [
  {
    id: 's1', type: 'google_sheets', name: 'Catalogue produits',
    state: 'ready', detail: 'Les données sont à jour et utilisables par l’automatisation.',
    lastSync: day(10, 9, 12), recordsSynced: 248, actionNeeded: null,
  },
  {
    id: 's2', type: 'local_bridge', name: 'Gestion magasin',
    state: 'syncing', detail: 'Le connecteur local est en ligne — synchronisation en cours.',
    lastSync: day(10, 10, 2), recordsSynced: 1_842, actionNeeded: null, connectorOnline: true,
  },
  {
    id: 's3', type: 'file', name: 'Liste prix septembre',
    state: 'processing', detail: 'Fichier reçu — nous le préparons pour l’automatisation.',
    lastSync: null, recordsSynced: null, actionNeeded: null, fileName: 'Liste-prix-septembre.xlsx',
  },
  {
    id: 's4', type: 'documents', name: 'Registres photographiés',
    state: 'attention', detail: '3 documents reçus — deux pages sont illisibles.',
    lastSync: day(9, 16, 40), recordsSynced: 3, actionNeeded: 'Reprendre les pages floues et les envoyer à nouveau.',
  },
  {
    id: 's5', type: 'cloud_api', name: 'Facturation en ligne',
    state: 'needs_setup', detail: null,
    lastSync: null, recordsSynced: null, actionNeeded: 'Indiquez le nom de votre logiciel et un contact — nous nous occupons du reste.',
  },
]

export interface CountryOption {
  code: string
  name_en: string
  name_ar: string
  currency: string
  dial: string
}

export async function fetchCountries(signal?: AbortSignal): Promise<CountryOption[]> {
  if (DEMO_MODE) return []
  const data = await apiJson<{ countries?: CountryOption[] }>('/api/countries', { signal })
  return Array.isArray(data.countries) ? data.countries : []
}
