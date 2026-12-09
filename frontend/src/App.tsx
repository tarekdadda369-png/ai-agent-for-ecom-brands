import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react'
import { MessagesSquare, Search } from 'lucide-react'
import { usePreferences } from '@/lib/i18n'
import { MobileNav, Rail, type PageKey } from '@/components/rail'
import { ChannelTabs, ConversationList } from '@/components/conversation-list'
import { Thread } from '@/components/thread'
import { ContactPanel } from '@/components/context-panel'
import { ApiErrorState, DemoBadge } from '@/components/api-error'
import { LoginPage } from '@/pages/login-page'
import {
  ApiError,
  DEMO_MODE,
  fetchContact,
  fetchMe,
  fetchMessages,
  fetchSnapshot,
  sendMessage,
  setConversationMode,
  type ConversationMode,
  type ConversationView,
  type ContactSummary,
  type Me,
  type MessageView,
  type Platform,
  type Snapshot,
} from '@/lib/data'

// Home is the landing page; secondary pages load on demand.
const HomePage = lazy(() => import('@/pages/home-page').then((m) => ({ default: m.HomePage })))
const CommentsPage = lazy(() => import('@/pages/comments-page').then((m) => ({ default: m.CommentsPage })))
const ConnectionsPage = lazy(() => import('@/pages/connections-page').then((m) => ({ default: m.ConnectionsPage })))
const SourcesPage = lazy(() => import('@/pages/sources-page').then((m) => ({ default: m.SourcesPage })))
const ProductsPage = lazy(() => import('@/pages/products-page').then((m) => ({ default: m.ProductsPage })))
const SettingsPage = lazy(() => import('@/pages/settings-page').then((m) => ({ default: m.SettingsPage })))

const CHANNELS: { platform: Platform; label: string }[] = [
  { platform: 'instagram', label: 'Instagram' },
  { platform: 'whatsapp', label: 'WhatsApp' },
  { platform: 'messenger', label: 'Messenger' },
]

function labelForChannel(platform: Platform) {
  return platform === 'messenger' ? 'Messenger' : platform === 'whatsapp' ? 'WhatsApp' : 'Instagram'
}

function initialsFor(name: string | null | undefined) {
  if (!name) return '?'
  return name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()
}

type AuthState = 'loading' | 'authed' | 'unauth' | 'error'

export default function App() {
  const [auth, setAuth] = useState<AuthState>('loading')
  const [me, setMe] = useState<Me | null>(null)
  const [page, setPage] = useState<PageKey>('home')
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [snapshotError, setSnapshotError] = useState(false)
  const [channel, setChannel] = useState<Platform>('instagram')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<{ conversation: ConversationView; messages: MessageView[] } | null>(null)
  const [contact, setContact] = useState<ContactSummary | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const { t } = usePreferences()

  const checkAuth = useCallback(() => {
    if (DEMO_MODE) {
      setMe({ userName: null, userEmail: null, workspaceName: null, role: null })
      setAuth('authed')
      return
    }
    setAuth('loading')
    fetchMe()
      .then((m) => {
        setMe(m)
        setAuth('authed')
      })
      .catch((err) => {
        setAuth(err instanceof ApiError && err.status === 401 ? 'unauth' : 'error')
      })
  }, [])

  useEffect(() => { checkAuth() }, [checkAuth])

  const loadSnapshot = useCallback(() => {
    const controller = new AbortController()
    setSnapshotError(false)
    fetchSnapshot(controller.signal)
      .then((s) => setSnapshot(s))
      .catch(() => {
        if (!controller.signal.aborted) setSnapshotError(true)
      })
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (auth !== 'authed') return
    return loadSnapshot()
  }, [auth, loadSnapshot])

  // Warm the lazy page chunks while the browser is idle.
  useEffect(() => {
    if (auth !== 'authed') return
    const prefetch = () => {
      void import('@/pages/home-page')
      void import('@/pages/comments-page')
      void import('@/pages/connections-page')
      void import('@/pages/sources-page')
      void import('@/pages/products-page')
      void import('@/pages/settings-page')
    }
    const idle = (window as Window & { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback
    if (idle) idle(() => prefetch())
    else window.setTimeout(prefetch, 1500)
  }, [auth])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      setContact(null)
      return
    }
    const controller = new AbortController()
    setLoadingDetail(true)
    // GET /api/conversations/:id live-syncs the thread from Meta before
    // returning it, so it can take a moment longer than a pure local read.
    // The loading state stays up until it resolves.
    fetchMessages(selectedId, controller.signal)
      .then((d) => {
        setDetail(d)
        return fetchContact(selectedId, controller.signal)
      })
      .then((c) => setContact(c))
      .catch(() => {
        if (!controller.signal.aborted) {
          setDetail(null)
          setContact(null)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingDetail(false)
      })
    return () => controller.abort()
  }, [selectedId])

  const visibleConversations = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    return (snapshot?.conversations ?? []).filter((conversation) => {
      if (conversation.platform !== channel) return false
      if (!normalizedQuery) return true
      return [conversation.contactName, conversation.lastMessage, conversation.accountName]
        .some((value) => value?.toLocaleLowerCase().includes(normalizedQuery))
    })
  }, [snapshot, channel, query])

  useEffect(() => {
    if (selectedId && !visibleConversations.some((conversation) => conversation.id === selectedId)) {
      setSelectedId(null)
    }
  }, [selectedId, visibleConversations])

  const selectedConversation = detail?.conversation ?? null

  // Optimistic mode switch, reverted if the API rejects it — never pretend.
  const handleModeChange = useCallback((mode: ConversationMode) => {
    if (!selectedId || !detail) return
    const previous = detail.conversation.mode
    setDetail((d) => (d ? { ...d, conversation: { ...d.conversation, mode } } : d))
    void setConversationMode(selectedId, mode).then((ok) => {
      if (!ok) setDetail((d) => (d ? { ...d, conversation: { ...d.conversation, mode: previous } } : d))
    })
  }, [selectedId, detail])

  // Real send: the message appears only when the API confirms it.
  const handleSend = useCallback(async (text: string): Promise<{ ok: boolean; error?: string }> => {
    if (!selectedId) return { ok: false, error: 'no_conversation' }
    const result = await sendMessage(selectedId, text)
    if (result.ok && result.message) {
      setDetail((d) => (d ? { ...d, messages: [...d.messages, result.message!] } : d))
      if (detail?.conversation.mode === 'ai') handleModeChange('human')
      return { ok: true }
    }
    return { ok: false, error: result.error }
  }, [selectedId, detail, handleModeChange])

  const openConversation = useCallback((id: string) => {
    const conversation = snapshot?.conversations.find((item) => item.id === id)
    if (conversation) setChannel(conversation.platform)
    setSelectedId(id)
    setPage('conversations')
  }, [snapshot])

  const channelMeta = useMemo(
    () => ({ label: labelForChannel(channel), icon: channel }),
    [channel],
  )

  const clearSelection = useCallback(() => setSelectedId(null), [])
  const currentUserName = me?.userName ?? me?.workspaceName ?? t('Vous')
  const loading = snapshot === null && !snapshotError
  const comingSoonChannel = channel !== 'instagram'

  if (auth === 'loading') {
    return (
      <div className="flex h-full min-h-0 items-center justify-center">
        <div className="skel h-[52px] w-[52px] rounded-full" />
      </div>
    )
  }

  if (auth === 'unauth') {
    return <LoginPage onSuccess={checkAuth} />
  }

  if (auth === 'error') {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <ApiErrorState onRetry={checkAuth} />
      </div>
    )
  }

  return (
    <div className="grid h-full min-h-0 grid-rows-[minmax(0,1fr)] lg:grid-cols-[68px_minmax(0,1fr)]">
      <Rail active={page} onNavigate={setPage} user={{ initials: initialsFor(me?.userName ?? me?.workspaceName) }} />
      <MobileNav active={page} onNavigate={setPage} />

      {page === 'home' && (
        <Suspense fallback={null}>
          <div className="flex min-h-0 min-w-0 overflow-hidden pb-[var(--mobile-nav-height)] lg:pb-0">
            <HomePage onOpenConversation={openConversation} onNavigate={setPage} />
          </div>
        </Suspense>
      )}

      {page === 'conversations' && (
        <section className={`grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)] grid-cols-1 overflow-hidden pb-[var(--mobile-nav-height)] lg:pb-0 xl:grid-cols-[348px_minmax(0,1fr)_300px] ${selectedConversation ? '' : 'lg:grid-cols-[348px_minmax(0,1fr)]'}`}>
          <div className={`flex min-h-0 min-w-0 flex-col border-r border-line ${selectedConversation ? 'hidden lg:flex' : 'flex'}`}>
            <div className="px-4 pb-3.5 pt-5">
              <div className="flex items-baseline gap-2">
                <h1 className="text-[16px] font-semibold tracking-[-0.02em]">{t('Conversations')}</h1>
                <span className="rounded-full border border-[rgba(103,199,232,0.18)] bg-accent-soft px-2 py-px font-mono text-[11px] text-accent-ink">
                  {snapshot?.conversations.length ?? '·'}
                </span>
                <span className="ml-auto"><DemoBadge /></span>
              </div>
              <div className="mt-3.5">
                <ChannelTabs
                  channels={CHANNELS}
                  active={channel}
                  onChange={setChannel}
                />
              </div>
              <label className="mt-3 flex min-h-11 items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] px-3.5 py-2 text-muted transition-[border-color,box-shadow] focus-within:border-accent-line focus-within:shadow-[0_0_0_3px_rgba(103,199,232,0.07)] light:bg-white/70">
                <Search aria-hidden className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
                <input value={query} onChange={(event) => setQuery(event.target.value)} aria-label={t('Rechercher une conversation…')} placeholder={t('Rechercher une conversation…')} className="w-full bg-transparent text-[13px] text-ink outline-none placeholder:text-faint" />
              </label>
            </div>
            {snapshotError ? (
              <ApiErrorState onRetry={loadSnapshot} />
            ) : (
              <ConversationList
                conversations={comingSoonChannel ? [] : visibleConversations}
                selectedId={selectedId}
                onSelect={setSelectedId}
                loading={loading}
                emptySearch={query.trim().length > 0}
                channel={channelMeta}
                comingSoon={comingSoonChannel}
              />
            )}
          </div>

          {selectedConversation ? (
            <Thread
              conversation={selectedConversation}
              messages={detail?.messages ?? []}
              loading={loadingDetail}
              mode={selectedConversation.mode}
              onModeChange={handleModeChange}
              onBack={clearSelection}
              currentUserName={currentUserName}
              onSend={handleSend}
            />
          ) : (
            <main className="hidden flex-1 flex-col items-center justify-center gap-2 px-10 text-center lg:flex">
              <div className="mb-1.5 grid h-16 w-16 place-items-center rounded-[22px] border border-accent-line bg-gradient-to-br from-[rgba(103,199,232,0.12)] to-[rgba(103,199,232,0.03)] text-accent-ink shadow-[0_0_34px_rgba(103,199,232,0.1)]">
                <MessagesSquare className="h-6 w-6" strokeWidth={1.5} />
              </div>
              <b className="text-[15px] font-semibold">{t('Sélectionnez une conversation')}</b>
              <p className="max-w-[340px] text-[13px] leading-[1.7] text-muted">
                {t("La discussion, les détails du projet et les actions apparaissent ici. L'assistant continue de répondre aux nouveaux clients en attendant.")}
              </p>
            </main>
          )}

          <ContactPanel contact={contact} />
        </section>
      )}

      {page === 'comments' && (
        <Suspense fallback={null}>
          <div className="flex min-h-0 min-w-0 overflow-hidden pb-[var(--mobile-nav-height)] lg:pb-0">
            <CommentsPage onOpenConversation={openConversation} currentUserName={currentUserName} />
          </div>
        </Suspense>
      )}
      {page === 'connections' && (
        <Suspense fallback={null}>
          <ConnectionsPage snapshot={snapshot} snapshotError={snapshotError} onRetry={loadSnapshot} />
        </Suspense>
      )}
      {page === 'sources' && (
        <Suspense fallback={null}>
          <SourcesPage />
        </Suspense>
      )}
      {page === 'products' && (
        <Suspense fallback={null}>
          <div className="flex min-h-0 min-w-0 overflow-hidden pb-[var(--mobile-nav-height)] lg:pb-0">
            <ProductsPage />
          </div>
        </Suspense>
      )}
      {page === 'settings' && (
        <Suspense fallback={null}>
          <SettingsPage me={me} onLoggedOut={checkAuth} />
        </Suspense>
      )}
    </div>
  )
}
