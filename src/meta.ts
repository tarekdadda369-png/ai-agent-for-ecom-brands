/**
 * meta.ts — live reads from the Meta Graph API (hybrid data plan).
 *
 * The webhook-fed SQLite DB is the PRIMARY source: Meta delivers every
 * DM/comment to our webhook in under a second and we save it immediately,
 * so panel reads are instant. Live-fetching everything on every load
 * would be slow and hit Meta rate limits, and Meta has no global
 * "list all comments" endpoint anyway (only per-media comments).
 *
 * The ONE live read we do: when a conversation is opened
 * (GET /api/conversations/:id), we also fetch the latest messages for
 * that thread from Meta and merge anything missing into the DB. This
 * fills gaps — e.g. messages the store owner sent from the Instagram
 * phone app, which never pass through our webhook.
 *
 * Rules: dedupe by mid (external message id) — never create duplicates;
 * read-only, so it runs regardless of LOG_ONLY / test mode; short 5s
 * timeout; any failure logs a warning and the caller returns DB data —
 * a Meta failure never 500s the thread.
 */
const FETCH_TIMEOUT_MS = 5000;

export type LiveMessage = {
  mid: string;
  text: string;
  fromId: string;
  createdAt: string;
};

function withTimeout(ms: number): { signal: AbortSignal; done: () => void } {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  return { signal: ctrl.signal, done: () => clearTimeout(t) };
}

export async function fetchLiveThreadMessages(opts: {
  base: string;
  version: string;
  token: string;
  igId: string;
  senderId: string;
}): Promise<LiveMessage[]> {
  const { base, version, token, igId, senderId } = opts;
  const headers = { Authorization: `Bearer ${token}` };
  // 1. Find the thread for this sender (Meta docs: /me/conversations?user_id=<IGSID>
  //    returns just that thread; older threads past the first page are found too).
  const listUrl = `${base}/${version}/me/conversations?${new URLSearchParams({ platform: 'instagram', user_id: senderId, fields: 'id,participants' })}`;
  const t1 = withTimeout(FETCH_TIMEOUT_MS);
  let listRes: Response;
  try {
    listRes = await fetch(listUrl, { headers, signal: t1.signal });
  } finally {
    t1.done();
  }
  if (!listRes.ok) throw new Error(`Meta /me/conversations failed: ${listRes.status}`);
  const list = (await listRes.json()) as {
    data?: { id: string; participants?: { data?: { id: string }[] } | { id: string }[] }[];
  };
  const thread = (list.data ?? []).find((c) => {
    const parts = c.participants;
    const ids: string[] = Array.isArray(parts)
      ? parts.map((p: any) => p?.id).filter(Boolean)
      : Array.isArray((parts as any)?.data)
        ? (parts as any).data.map((p: any) => p?.id).filter(Boolean)
        : [];
    return ids.length === 0 || ids.includes(senderId); // user_id filter: Meta already picked the thread
  });
  if (!thread) return [];
  // 2. Read that thread's messages.
  const msgUrl = `${base}/${version}/${thread.id}/messages?fields=id,created_time,from,message&limit=50`;
  const t2 = withTimeout(FETCH_TIMEOUT_MS);
  let msgRes: Response;
  try {
    msgRes = await fetch(msgUrl, { headers, signal: t2.signal });
  } finally {
    t2.done();
  }
  if (!msgRes.ok) throw new Error(`Meta thread messages failed: ${msgRes.status}`);
  const msgs = (await msgRes.json()) as {
    data?: { id: string; created_time?: string; from?: { id: string }; message?: string }[];
  };
  return (msgs.data ?? [])
    .filter((m) => m?.id && typeof m.message === 'string')
    .map((m) => ({
      mid: m.id,
      text: m.message as string,
      fromId: m.from?.id ?? '',
      createdAt: m.created_time ? new Date(m.created_time).toISOString() : new Date().toISOString(),
    }));
}
