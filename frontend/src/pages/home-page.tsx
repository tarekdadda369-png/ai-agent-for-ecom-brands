import { useCallback, useEffect, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import {
  Banknote, Check, MessageCircle, MessagesSquare, OctagonX, Play, ShoppingBag, UserRound, Users,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { GlowButton } from '@/components/ui/glow-button'
import { ApiErrorState, DemoBadge } from '@/components/api-error'
import { OrdersChart } from '@/components/home/orders-chart'
import { SetupChecklist, type SetupStep } from '@/components/home/setup-checklist'
import { OrderStatusSelect, statusLabel } from '@/components/home/order-status'
import {
  DEMO_MODE,
  fetchConnections,
  fetchProducts,
  fetchStats,
  fetchStoreInfo,
  resolveHuman,
  setAgentRunning,
  setTestMode,
  updateOrderStatus,
  type ActivityItem,
  type OrderStatus,
  type Period,
  type StatsView,
} from '@/lib/data'
import type { PageKey } from '@/components/rail'

/* ------------------------------------------------------------------ */
/* Small building blocks                                                */
/* ------------------------------------------------------------------ */

function StatCard({
  label, value, sub, icon: Icon, tone,
}: { label: string; value: string; sub?: string; icon: typeof MessagesSquare; tone: 'accent' | 'amber' }) {
  return (
    <div className="card">
      <div className="flex items-center gap-2.5">
        <span className={cn(
          'grid h-9 w-9 shrink-0 place-items-center rounded-[11px] border',
          tone === 'accent' ? 'border-accent-line bg-accent-soft text-accent-ink' : 'border-amber-line bg-amber-soft text-amber',
        )}>
          <Icon className="h-4 w-4" strokeWidth={1.7} />
        </span>
        <span className="text-[12.5px] font-medium text-muted">{label}</span>
      </div>
      <p className="mt-3 truncate font-mono text-[26px] font-semibold leading-none tracking-[-0.02em] text-ink">{value}</p>
      <p className="mt-2 min-h-[18px] truncate text-[12px] text-muted">{sub ?? ''}</p>
    </div>
  )
}

function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="relative flex h-11 w-12 shrink-0 items-center outline-none disabled:opacity-60"
    >
      <span
        aria-hidden
        className={cn(
          'absolute start-0 h-6 w-11 rounded-full border transition-colors duration-300',
          checked ? 'border-accent-line bg-accent/20' : 'border-line-strong bg-white/[0.055] light:bg-black/[0.06]',
        )}
      />
      <motion.span
        aria-hidden
        initial={false}
        animate={{ insetInlineStart: checked ? 23 : 3 }}
        transition={{ type: 'spring', stiffness: 520, damping: 32, mass: 0.72 }}
        className={cn(
          'absolute h-[18px] w-[18px] rounded-full border',
          checked ? 'border-white/30 bg-accent' : 'border-white/10 bg-ink-2 light:bg-white',
        )}
      />
    </button>
  )
}

function CardHeader({ title, count, tone = 'accent', icon: Icon }: { title: string; count?: number | string; tone?: 'accent' | 'amber'; icon?: typeof Users }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <h2 className="flex items-center gap-2 text-[13px] font-semibold text-ink-2">
        {Icon && <Icon className="h-3.5 w-3.5 text-muted" />}
        {title}
      </h2>
      {count !== undefined && (
        <span className={cn(
          'rounded-full border px-2 py-px font-mono text-[11px]',
          tone === 'accent' ? 'border-accent-line bg-accent-soft text-accent-ink' : 'border-amber-line bg-amber-soft text-amber',
        )}>
          {count}
        </span>
      )}
    </div>
  )
}

const PERIODS: { value: Period; label: string }[] = [
  { value: 7, label: '7 jours' },
  { value: 30, label: '30 jours' },
  { value: null, label: 'Tout' },
]

const COMMENT_STATUS: Record<string, string> = {
  new: 'en attente',
  ai_replied: 'répondu par l’agent',
  human_replied: 'répondu par vous',
  replied: 'répondu',
  ignored: 'ignoré',
  failed: 'échec d’envoi',
}

const ACTIVITY_ICON: Record<string, typeof ShoppingBag> = {
  order: ShoppingBag,
  comment: MessageCircle,
  dm: MessagesSquare,
  human: UserRound,
}

/* ------------------------------------------------------------------ */
/* Page                                                                 */
/* ------------------------------------------------------------------ */

interface Setup {
  connected: boolean
  products: number
  storeReady: boolean
  countrySet: boolean
}

export function HomePage({
  onOpenConversation,
  onNavigate,
}: {
  onOpenConversation: (id: string) => void
  onNavigate: (key: PageKey) => void
}) {
  const { t, formatNumber, formatDate, formatTime } = usePreferences()
  const [period, setPeriod] = useState<Period>(30)
  const [stats, setStats] = useState<StatsView | null>(null)
  const [setup, setSetup] = useState<Setup | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [showAllOrders, setShowAllOrders] = useState(false)

  const load = useCallback((p: Period) => {
    setFailed(false)
    const controller = new AbortController()
    fetchStats(p, controller.signal)
      .then(setStats)
      .catch(() => { if (!controller.signal.aborted) setFailed(true) })
    // The checklist is best-effort: a failure here never blocks the numbers.
    Promise.allSettled([fetchConnections(controller.signal), fetchProducts(controller.signal), fetchStoreInfo(controller.signal)])
      .then(([c, pr, info]) => {
        if (controller.signal.aborted) return
        setSetup({
          connected: c.status === 'fulfilled' && c.value.some((x) => x.status === 'active'),
          products: pr.status === 'fulfilled' ? pr.value.length : 0,
          storeReady: info.status === 'fulfilled' && !!info.value.delivery.trim() && !!info.value.payment.trim(),
          countrySet: info.status === 'fulfilled' && !!info.value.country,
        })
      })
    return () => controller.abort()
  }, [])

  useEffect(() => load(period), [load, period])

  const flash = (msg: string) => {
    setNotice(msg)
    window.setTimeout(() => setNotice((m) => (m === msg ? null : m)), 4000)
  }

  const toggleAgent = async () => {
    if (!stats || busy) return
    setBusy('agent')
    const next = !stats.agentRunning
    if (await setAgentRunning(next)) setStats({ ...stats, agentRunning: next })
    else flash(t('Échec de la connexion — réessayez.'))
    setBusy(null)
  }

  const toggleTestMode = async (next: boolean) => {
    if (!stats || busy) return
    setBusy('test')
    if (await setTestMode(next)) setStats({ ...stats, testMode: next })
    else flash(t('Échec de la connexion — réessayez.'))
    setBusy(null)
  }

  const changeOrderStatus = async (id: string, status: OrderStatus) => {
    if (!stats) return
    setBusy(`order:${id}`)
    const ok = await updateOrderStatus(id, status)
    if (ok) setStats({ ...stats, orders: stats.orders.map((o) => (o.id === id ? { ...o, status } : o)) })
    else flash(t('Impossible de modifier la commande — réessayez.'))
    setBusy(null)
  }

  const markResolved = async (id: string) => {
    if (!stats) return
    setBusy(`human:${id}`)
    if (await resolveHuman(id)) {
      setStats({ ...stats, humanQueue: stats.humanQueue.filter((h) => h.id !== id), openHuman: Math.max(0, stats.openHuman - 1) })
    } else {
      flash(t('Échec de la connexion — réessayez.'))
    }
    setBusy(null)
  }

  const when = useCallback((iso: string | null) => {
    if (!iso) return ''
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    const today = new Date().toDateString() === d.toDateString()
    return today ? formatTime(d) : `${formatDate(d, { day: 'numeric', month: 'short' })} · ${formatTime(d)}`
  }, [formatDate, formatTime])

  /** A short, localized sentence for one activity row. */
  const activitySentence = (a: ActivityItem) => {
    const who = <b className="font-semibold text-ink">{a.actor || t('Inconnu')}</b>
    const quote = a.subject ? <span dir="auto" className="text-muted"> “{a.subject.length > 90 ? `${a.subject.slice(0, 90)}…` : a.subject}”</span> : null
    switch (a.type) {
      case 'order':
        return (
          <>
            {who} {t('a commandé')} <span dir="auto">{a.subject}</span>
            {a.amount != null && <span className="font-mono"> · {formatNumber(a.amount)} {a.currency ?? ''}</span>}
            {a.status && <span className="text-muted"> · {t(statusLabel(a.status))}</span>}
          </>
        )
      case 'comment':
        return (
          <>
            {who} {t('a commenté')}{quote}
            {a.status && COMMENT_STATUS[a.status] && <span className="text-muted"> · {t(COMMENT_STATUS[a.status])}</span>}
          </>
        )
      case 'dm':
        return <>{t('Nouvelle conversation avec')} {who}</>
      default:
        return <>{who} {t('transféré à un humain')}{a.subject && <span className="text-muted"> · {a.subject}</span>}</>
    }
  }

  const steps: SetupStep[] = useMemo(() => {
    if (!setup || !stats) return []
    return [
      {
        key: 'connect', done: setup.connected, label: t('Connecter Instagram'),
        hint: t('L’agent lit vos commentaires et messages une fois le compte connecté.'),
        action: t('Connecter'), onAction: () => onNavigate('connections'),
      },
      {
        key: 'products', done: setup.products > 0, label: t('Ajouter vos produits'),
        hint: t('Prix, tailles et stock : l’agent ne vend que ce qui est dans le catalogue.'),
        action: t('Produits'), onAction: () => onNavigate('products'),
      },
      {
        key: 'store', done: setup.countrySet && setup.storeReady, label: t('Pays, livraison et paiement'),
        hint: t('Le pays fixe la devise et le format des numéros de téléphone.'),
        action: t('Compléter'), onAction: () => onNavigate('products'),
      },
      {
        key: 'live', done: !stats.testMode, label: t('Passer en mode réel'),
        hint: t('En mode test, l’agent répond sans rien envoyer aux clients.'),
        action: t('Activer'), onAction: () => void toggleTestMode(false),
      },
    ]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setup, stats, t])

  if (failed) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <ApiErrorState onRetry={() => load(period)} />
      </section>
    )
  }

  const loading = stats === null
  const revenue = stats?.revenue ?? []
  const mainRevenue = revenue[0] ?? { currency: stats?.currency ?? 'SAR', total: 0 }
  const otherRevenue = revenue.slice(1).map((r) => `${formatNumber(r.total)} ${r.currency}`).join(' · ')
  const orders = stats?.orders ?? []
  const visibleOrders = showAllOrders ? orders : orders.slice(0, 6)
  const humanQueue = stats?.humanQueue ?? []
  const activity: ActivityItem[] = stats?.activity ?? []
  const replies = stats?.replies
  const replyTotal = replies ? replies.rules + replies.ai : 0
  const chartTotal = (stats?.daily ?? []).reduce((s, d) => s + d.orders, 0)

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
      {/* Header: store name, date, period filter (one row, above everything it filters). */}
      <div className="border-b border-line px-4 pb-5 pt-6 sm:px-6 2xl:px-0">
        <div className="mx-auto flex max-w-[1080px] flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            <h1 className="truncate text-[17px] font-semibold tracking-[-0.02em]">{stats?.storeName || t('Accueil')}</h1>
            <p className="mt-1.5 text-[13px] leading-[1.7] text-muted">
              {formatDate(new Date(), { weekday: 'long', day: 'numeric', month: 'long' })}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <DemoBadge />
            <div role="tablist" aria-label={t('Période')} className="flex rounded-[11px] border border-line bg-white/[0.03] p-0.5 light:bg-black/[0.03]">
              {PERIODS.map((p) => (
                <button
                  key={String(p.value)}
                  role="tab"
                  aria-selected={period === p.value}
                  onClick={() => setPeriod(p.value)}
                  className={cn(
                    'min-h-8 rounded-[9px] px-3 text-[12.5px] font-medium transition-colors',
                    period === p.value ? 'bg-accent-soft text-accent-ink shadow-[inset_0_0_0_1px_var(--color-accent-line)]' : 'text-muted hover:text-ink',
                  )}
                >
                  {t(p.label)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1080px] space-y-4 px-4 py-6 sm:px-6 2xl:px-0">
        {notice && (
          <p role="alert" className="rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[12.5px] text-amber-ink">{notice}</p>
        )}

        {steps.length > 0 && <SetupChecklist steps={steps} />}

        {/* Agent control — compact: status, test mode, one clear action. */}
        <div className="card flex flex-wrap items-center gap-x-5 gap-y-3" style={{ padding: 16 }}>
          {loading ? (
            <div className="skel h-8 w-full" aria-busy />
          ) : (
            <>
              <span className={cn(
                'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12.5px] font-semibold',
                stats.agentRunning ? 'border-accent-line bg-accent-soft text-accent-ink' : 'border-amber-line bg-amber-soft text-amber',
              )}>
                <span className={cn('h-[7px] w-[7px] rounded-full', stats.agentRunning ? 'bg-accent' : 'bg-amber')} />
                {stats.agentRunning ? t('Agent actif') : t('Agent arrêté')}
              </span>
              <span className="order-last min-w-0 basis-full text-[12.5px] leading-[1.6] text-muted lg:order-none lg:basis-auto lg:flex-1">
                {stats.testMode
                  ? t('Mode test : l’agent répond mais rien n’est envoyé aux clients.')
                  : replyTotal > 0
                    ? t('{total} réponses envoyées — {rules} sans IA, {ai} par IA', { total: formatNumber(replyTotal), rules: formatNumber(replies!.rules), ai: formatNumber(replies!.ai) })
                    : t('L’agent répond automatiquement aux commentaires et messages.')}
              </span>
              <span className="ms-auto flex items-center gap-2 lg:ms-0">
                <span className="text-[12.5px] font-medium text-ink-2">{t('Mode test')}</span>
                <Switch checked={stats.testMode} disabled={busy === 'test'} onChange={(v) => void toggleTestMode(v)} label={t('Mode test')} />
              </span>
              <GlowButton
                variant={stats.agentRunning ? 'amber' : 'accent'}
                onClick={() => void toggleAgent()}
                className="w-full justify-center sm:w-auto"
                icon={stats.agentRunning ? <OctagonX className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              >
                {stats.agentRunning ? t('Arrêter l’agent') : t('Démarrer l’agent')}
              </GlowButton>
            </>
          )}
        </div>

        {/* KPIs with conversion between steps. */}
        {loading ? (
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4" aria-busy>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="card"><div className="skel mb-3 h-[11px] w-1/2" /><div className="skel h-[26px] w-1/3" /></div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
            <StatCard label={t('Commentaires d’achat')} value={formatNumber(stats.commentsHandled)} icon={MessageCircle} tone="accent" />
            <StatCard
              label={t('Conversations')}
              value={formatNumber(stats.dmsStarted)}
              sub={stats.commentsHandled ? t('{rate} % des commentaires', { rate: stats.funnel.dmRate }) : undefined}
              icon={MessagesSquare}
              tone="accent"
            />
            <StatCard
              label={t('Commandes')}
              value={formatNumber(stats.ordersTaken)}
              sub={stats.dmsStarted ? t('{rate} % des conversations', { rate: stats.funnel.orderRate }) : undefined}
              icon={ShoppingBag}
              tone="amber"
            />
            <StatCard
              label={t('Revenu')}
              value={`${formatNumber(mainRevenue.total)} ${mainRevenue.currency}`}
              sub={otherRevenue ? `+ ${otherRevenue}` : t('Hors commandes annulées')}
              icon={Banknote}
              tone="amber"
            />
          </div>
        )}

        {/* Orders per day */}
        <div className="card" style={{ padding: 18 }}>
          <CardHeader title={t('Commandes par jour')} count={loading ? '·' : chartTotal} />
          {loading ? (
            <div className="skel mt-4 h-[150px] w-full" aria-busy />
          ) : (
            <div className="mt-3">
              <OrdersChart data={stats.daily} currency={revenue.length <= 1 ? mainRevenue.currency : null} />
              {chartTotal === 0 && (
                <p className="mt-1 text-center text-[12.5px] text-muted">{t('Aucune commande sur cette période.')}</p>
              )}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.35fr_1fr]">
          {/* Orders — status is editable in place. */}
          <div className="card" style={{ padding: 18 }}>
            <CardHeader title={t('Commandes récentes')} count={loading ? '·' : orders.length} />
            {loading ? (
              <div className="mt-4 space-y-3" aria-busy>{[0, 1, 2].map((i) => <div key={i} className="skel h-[44px] w-full" />)}</div>
            ) : orders.length === 0 ? (
              <p className="mt-4 text-[13px] leading-[1.7] text-muted">{t('Aucune commande pour le moment. Elles apparaîtront ici dès qu’un client commande en message privé.')}</p>
            ) : (
              <>
                <ul className="mt-2 divide-y divide-line">
                  {visibleOrders.map((o) => (
                    <li key={o.id} className="flex min-h-14 items-center gap-3 py-2.5">
                      <button
                        type="button"
                        disabled={!o.sender}
                        onClick={() => o.sender && onOpenConversation(o.sender)}
                        className="flex min-w-0 flex-1 items-center gap-3 text-start disabled:cursor-default"
                        title={o.sender ? t('Ouvrir la conversation') : undefined}
                      >
                        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-line bg-white/[0.05] text-[11px] font-semibold text-ink-2 light:bg-black/[0.04]">
                          {(o.name ?? '?').slice(0, 2).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13.5px] font-semibold">{o.name ?? t('Inconnu')}</span>
                          <span className="block truncate text-[12.5px] text-muted">
                            {[o.productName, o.size, o.city].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                      </button>
                      <span className="hidden shrink-0 text-end sm:block">
                        <span className="block font-mono text-[13px] font-semibold text-ink">
                          {o.price != null ? `${formatNumber(o.price)} ${o.currency}` : '—'}
                        </span>
                        <span className="block font-mono text-[11px] text-muted">{when(o.createdAt)}</span>
                      </span>
                      <OrderStatusSelect value={o.status} disabled={busy === `order:${o.id}`} onChange={(s) => void changeOrderStatus(o.id, s)} />
                    </li>
                  ))}
                </ul>
                {orders.length > 6 && (
                  <button
                    type="button"
                    onClick={() => setShowAllOrders((v) => !v)}
                    className="mt-2 min-h-9 w-full rounded-[10px] text-[12.5px] font-medium text-muted hover:text-ink"
                  >
                    {showAllOrders ? t('Voir moins') : t('Voir les {count} commandes', { count: orders.length })}
                  </button>
                )}
              </>
            )}
          </div>

          {/* Human queue — what the agent could not (or must not) handle alone. */}
          <div className="card" style={{ padding: 18 }}>
            <CardHeader title={t('À traiter par vous')} icon={Users} tone="amber" count={loading ? '·' : stats.openHuman} />
            {loading ? (
              <div className="mt-4 space-y-3" aria-busy>{[0, 1].map((i) => <div key={i} className="skel h-[44px] w-full" />)}</div>
            ) : humanQueue.length === 0 ? (
              <p className="mt-4 flex items-center gap-2 text-[13px] leading-[1.7] text-muted">
                <Check className="h-4 w-4 text-accent" /> {t('Rien en attente — l’agent gère tout.')}
              </p>
            ) : (
              <ul className="mt-2 divide-y divide-line">
                {humanQueue.slice(0, 8).map((item) => (
                  <li key={item.id} className="py-2.5">
                    <div className="flex items-start gap-3">
                      <span className="min-w-0 flex-1">
                        <span className="flex items-baseline gap-2">
                          <span className="truncate text-[13.5px] font-semibold">{item.username ? `@${item.username}` : item.sender ?? t('Inconnu')}</span>
                          <span className="shrink-0 font-mono text-[11px] text-muted">{when(item.createdAt)}</span>
                        </span>
                        {item.reason && <span className="block text-[12px] font-medium text-amber-ink">{item.reason}</span>}
                        {item.text && <span className="mt-0.5 line-clamp-2 block text-[12.5px] leading-[1.55] text-muted">“{item.text}”</span>}
                      </span>
                    </div>
                    <div className="mt-2 flex gap-2">
                      {item.sender && (
                        <button
                          type="button"
                          onClick={() => onOpenConversation(item.sender!)}
                          className="min-h-8 rounded-[9px] border border-accent-line bg-accent-soft px-3 text-[12px] font-semibold text-accent-ink"
                        >
                          {t('Répondre')}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={busy === `human:${item.id}`}
                        onClick={() => void markResolved(item.id)}
                        className="inline-flex min-h-8 items-center gap-1 rounded-[9px] border border-line px-3 text-[12px] font-medium text-muted hover:text-ink disabled:opacity-60"
                      >
                        <Check className="h-3.5 w-3.5" /> {t('Traité')}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* Recent activity */}
        <div className="card" style={{ padding: 18 }}>
          <CardHeader title={t('Activité récente')} />
          {loading ? (
            <div className="mt-4 space-y-2" aria-busy>{[0, 1, 2].map((i) => <div key={i} className="skel h-[14px] w-full" />)}</div>
          ) : activity.length === 0 ? (
            <p className="mt-3 text-[13px] leading-[1.7] text-muted">{t('Aucune activité pour le moment.')}</p>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {activity.slice(0, 8).map((a, i) => {
                const Icon = ACTIVITY_ICON[a.type] ?? MessageCircle
                const body = (
                  <>
                    <Icon className="mt-[3px] h-3.5 w-3.5 shrink-0 text-muted" aria-hidden />
                    <span className="min-w-0 flex-1 text-[13px] leading-[1.55] text-ink-2">
                      {activitySentence(a)}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-muted">{when(a.ts)}</span>
                  </>
                )
                return (
                  <li key={`${a.ts}-${i}`}>
                    {a.ref ? (
                      <button type="button" onClick={() => onOpenConversation(a.ref!)} className="flex w-full items-start gap-3 py-2 text-start hover:text-ink">
                        {body}
                      </button>
                    ) : (
                      <div className="flex items-start gap-3 py-2">{body}</div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {DEMO_MODE && (
          <p className="pb-2 text-center font-mono text-[11px] uppercase tracking-[0.08em] text-amber">{t('Données de démonstration')}</p>
        )}
      </div>
    </section>
  )
}
