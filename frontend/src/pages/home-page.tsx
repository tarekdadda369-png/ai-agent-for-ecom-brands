import { useCallback, useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { MessagesSquare, OctagonX, Play, ShoppingBag, MessageCircle, Banknote, Users } from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { GlowButton } from '@/components/ui/glow-button'
import { ApiErrorState, DemoBadge } from '@/components/api-error'
import {
  DEMO_MODE,
  fetchOrders,
  fetchStats,
  fetchTestMode,
  setAgentRunning,
  setTestMode,
  type OrderView,
  type StatsView,
} from '@/lib/data'
import type { PageKey } from '@/components/rail'

function orderName(o: OrderView) {
  return o.customerName ?? o.name ?? null
}
function orderProduct(o: OrderView) {
  return o.productName ?? o.product ?? null
}
function orderTotal(o: OrderView) {
  return o.total ?? o.value ?? o.totalValueSar ?? null
}
function orderAt(o: OrderView) {
  return o.createdAt ?? o.at ?? null
}

function StatCard({ label, value, icon: Icon, tone }: { label: string; value: string; icon: typeof MessagesSquare; tone: 'accent' | 'amber' }) {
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
      <p className="mt-3 font-mono text-[26px] font-semibold leading-none tracking-[-0.02em] text-ink">{value}</p>
    </div>
  )
}

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className="relative flex h-11 w-12 shrink-0 items-center outline-none"
    >
      <motion.span
        aria-hidden
        className={cn(
          'absolute start-0 h-6 w-11 rounded-full border shadow-[inset_0_1px_2px_rgba(0,0,0,0.22)] transition-[border-color,background-color,box-shadow] duration-300',
          checked
            ? 'border-accent-line bg-[rgba(103,199,232,0.18)] shadow-[inset_0_1px_2px_rgba(0,0,0,0.16),0_0_16px_rgba(103,199,232,0.16)]'
            : 'border-line-strong bg-white/[0.055] light:bg-black/[0.06]',
        )}
      />
      <motion.span
        aria-hidden
        initial={false}
        animate={{ insetInlineStart: checked ? 23 : 3 }}
        transition={{ type: 'spring', stiffness: 520, damping: 32, mass: 0.72 }}
        className={cn(
          'absolute h-[18px] w-[18px] rounded-full border',
          checked
            ? 'border-white/30 bg-accent shadow-[0_2px_7px_rgba(0,0,0,0.3),0_0_10px_rgba(103,199,232,0.55)]'
            : 'border-white/10 bg-ink-2 shadow-[0_2px_6px_rgba(0,0,0,0.32)] light:bg-white',
        )}
      />
    </button>
  )
}

export function HomePage({
  onOpenConversation,
  onNavigate,
}: {
  onOpenConversation: (id: string) => void
  onNavigate: (key: PageKey) => void
}) {
  const [stats, setStats] = useState<StatsView | null>(null)
  const [orders, setOrders] = useState<OrderView[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [agentRunning, setAgentRunningState] = useState(true)
  const [testMode, setTestModeState] = useState(false)
  const [agentBusy, setAgentBusy] = useState(false)
  const [agentError, setAgentError] = useState<string | null>(null)
  const [testBusy, setTestBusy] = useState(false)
  const { t, formatNumber, formatDate, formatTime } = usePreferences()

  const load = useCallback(() => {
    setFailed(false)
    const controller = new AbortController()
    Promise.all([fetchStats(controller.signal), fetchOrders(controller.signal), fetchTestMode(controller.signal)])
      .then(([s, o, tm]) => {
        setStats(s)
        setOrders(o)
        if (typeof s.agentRunning === 'boolean') setAgentRunningState(s.agentRunning)
        setTestModeState(s.testMode ?? tm)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [])

  useEffect(() => load(), [load])

  const toggleAgent = async () => {
    if (agentBusy) return
    setAgentBusy(true)
    setAgentError(null)
    const next = !agentRunning
    const ok = await setAgentRunning(next)
    if (ok) setAgentRunningState(next)
    else setAgentError(t('Échec de la connexion — réessayez.'))
    setAgentBusy(false)
  }

  const toggleTestMode = async (next: boolean) => {
    if (testBusy) return
    setTestBusy(true)
    const ok = await setTestMode(next)
    if (ok) setTestModeState(next)
    setTestBusy(false)
  }

  if (failed) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <ApiErrorState onRetry={load} />
      </section>
    )
  }

  const loading = stats === null || orders === null
  const funnel = stats?.funnel ?? { comments: 0, dms: 0, orders: 0 }
  const funnelMax = Math.max(funnel.comments, funnel.dms, funnel.orders, 1)
  const funnelRows = [
    { label: t('Commentaires'), value: funnel.comments },
    { label: t('Messages privés'), value: funnel.dms },
    { label: t('Commandes'), value: funnel.orders },
  ]
  const humanQueue = stats?.humanQueue ?? []
  const activity = stats?.activity ?? []

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
      <div className="border-b border-line px-4 pb-6 pt-6 sm:px-6 2xl:px-0">
        <div className="mx-auto flex max-w-[1080px] flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-[17px] font-semibold tracking-[-0.02em]">{t('Accueil')}</h1>
            <p className="mt-1.5 text-[13px] leading-[1.7] text-muted">
              {t('Aujourd’hui')} · {formatDate(new Date(), { weekday: 'long', day: 'numeric', month: 'long' })}
            </p>
          </div>
          <DemoBadge />
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1080px] space-y-4 px-4 py-6 sm:px-6 2xl:px-0">
        {/* Agent control — phone-first: full-width big button, status on top. */}
        <div className="card flex flex-col gap-4" style={{ padding: 18 }}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className={cn(
              'inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[12.5px] font-semibold',
              agentRunning ? 'border-accent-line bg-accent-soft text-accent-ink' : 'border-amber-line bg-amber-soft text-amber',
            )}>
              <span className={cn('h-[7px] w-[7px] rounded-full', agentRunning ? 'bg-accent shadow-[0_0_8px_rgba(103,199,232,0.9)]' : 'bg-amber')} />
              {agentRunning ? t('Agent actif') : t('Agent arrêté')}
            </span>
            <div className="flex items-center gap-3">
              <span className="text-[13px] font-medium text-ink-2">{t('Mode test')}</span>
              <Switch checked={testMode} onChange={(v) => void toggleTestMode(v)} label={t('Mode test')} />
            </div>
          </div>
          {testMode && (
            <p className="rounded-xl border border-accent-line bg-accent-soft px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-accent-ink">
              {t('Le mode test est activé — aucune réponse réelle n’est envoyée.')}
            </p>
          )}
          {agentError && (
            <p role="alert" className="rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-amber-ink">
              {agentError}
            </p>
          )}
          <GlowButton
            variant={agentRunning ? 'amber' : 'accent'}
            onClick={() => void toggleAgent()}
            className="w-full justify-center !min-h-14 !px-5 !py-3 !text-[15px]"
            icon={agentRunning ? <OctagonX className="h-4 w-4" /> : <Play className="h-4 w-4" />}
          >
            {agentRunning ? t('Arrêter l’agent') : t('Démarrer l’agent')}
          </GlowButton>
        </div>

        {/* Today's numbers — stacked on phones, 2-up on small tablets, 4-up on desktop. */}
        {loading ? (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-busy>
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="card"><div className="skel mb-3 h-[11px] w-1/2" /><div className="skel h-[26px] w-1/3" /></div>
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <StatCard label={t('Commentaires')} value={formatNumber(stats?.commentsHandled ?? 0)} icon={MessageCircle} tone="accent" />
            <StatCard label={t('Messages privés')} value={formatNumber(stats?.dmsStarted ?? 0)} icon={MessagesSquare} tone="accent" />
            <StatCard label={t('Commandes')} value={formatNumber(stats?.ordersTaken ?? 0)} icon={ShoppingBag} tone="amber" />
            <StatCard label={t('Revenu')} value={`${formatNumber(stats?.totalValueSar ?? 0)} SAR`} icon={Banknote} tone="amber" />
          </div>
        )}

        {/* Funnel — simple bars, no chart library. */}
        <div className="card" style={{ padding: 18 }}>
          <h2 className="text-[12.5px] font-semibold text-muted">{t('Entonnoir')}</h2>
          {loading ? (
            <div className="mt-4 space-y-3" aria-busy>
              {[0, 1, 2].map((i) => <div key={i} className="skel h-[26px] w-full" />)}
            </div>
          ) : (
            <div className="mt-4 space-y-3">
              {funnelRows.map((row) => (
                <div key={row.label} className="flex items-center gap-3">
                  <span className="w-[110px] shrink-0 text-[12.5px] font-medium text-muted">{row.label}</span>
                  <div className="h-[26px] min-w-0 flex-1 overflow-hidden rounded-lg border border-line bg-white/[0.03] light:bg-black/[0.04]">
                    <div
                      className="flex h-full items-center rounded-lg bg-gradient-to-r from-[rgba(103,199,232,0.35)] to-[rgba(103,199,232,0.14)] px-2 transition-[width] duration-500"
                      style={{ width: `${Math.max(Math.round((row.value / funnelMax) * 100), row.value > 0 ? 4 : 0)}%` }}
                    />
                  </div>
                  <span className="w-10 shrink-0 text-end font-mono text-[13px] font-semibold text-ink">{formatNumber(row.value)}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {/* Orders */}
          <div className="card" style={{ padding: 18 }}>
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="text-[12.5px] font-semibold text-muted">{t('Commandes récentes')}</h2>
              <span className="rounded-full border border-[rgba(103,199,232,0.18)] bg-accent-soft px-2 py-px font-mono text-[11px] text-accent-ink">
                {loading ? '·' : orders.length}
              </span>
            </div>
            {loading ? (
              <div className="mt-4 space-y-3" aria-busy>
                {[0, 1, 2].map((i) => <div key={i} className="skel h-[38px] w-full" />)}
              </div>
            ) : orders.length === 0 ? (
              <p className="mt-4 text-[13px] leading-[1.7] text-muted">{t('Aucune commande pour le moment.')}</p>
            ) : (
              <ul className="mt-3 divide-y divide-[rgba(255,255,255,0.06)]">
                {orders.slice(0, 8).map((o) => (
                  <li key={o.id} className="flex min-h-11 items-center gap-3 py-2.5">
                    <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-line bg-gradient-to-br from-white/[0.09] to-white/[0.03] text-[11px] font-semibold text-ink-2">
                      {(orderName(o) ?? '?').slice(0, 2).toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13.5px] font-semibold">{orderName(o) ?? t('Inconnu')}</span>
                      <span className="block truncate text-[12.5px] text-muted">
                        {orderProduct(o) ?? ''}{orderProduct(o) && o.size ? ` · ${o.size}` : o.size ?? ''}{o.city ? ` · ${o.city}` : ''}
                      </span>
                    </span>
                    <span className="shrink-0 text-end">
                      <span className="block font-mono text-[13px] font-semibold text-ink">
                        {orderTotal(o) != null ? `${formatNumber(orderTotal(o)!)} ${o.currency ?? 'SAR'}` : '—'}
                      </span>
                      <span className="block font-mono text-[11px] text-muted">{orderAt(o) ? formatDate(orderAt(o)!, { day: 'numeric', month: 'short' }) : ''}</span>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Human queue */}
          <div className="card" style={{ padding: 18 }}>
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="flex items-center gap-2 text-[12.5px] font-semibold text-muted">
                <Users className="h-3.5 w-3.5" />
                {t('File humaine')}
              </h2>
              <span className="rounded-full border border-amber-line bg-amber-soft px-2 py-px font-mono text-[11px] text-amber">
                {loading ? '·' : (stats?.openHuman ?? humanQueue.length)}
              </span>
            </div>
            {loading ? (
              <div className="mt-4 space-y-3" aria-busy>
                {[0, 1].map((i) => <div key={i} className="skel h-[38px] w-full" />)}
              </div>
            ) : humanQueue.length === 0 ? (
              <p className="mt-4 text-[13px] leading-[1.7] text-muted">{t('Aucun cas en attente.')}</p>
            ) : (
              <ul className="mt-3 divide-y divide-[rgba(255,255,255,0.06)]">
                {humanQueue.map((item) => (
                  <li key={item.id} className="py-2.5">
                    <button
                      onClick={() => item.conversationId && onOpenConversation(item.conversationId)}
                      disabled={!item.conversationId}
                      className="flex min-h-11 w-full items-center gap-3 text-start"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13.5px] font-semibold">{item.contactName ?? item.name ?? t('Inconnu')}</span>
                        <span className="block truncate text-[12.5px] text-muted">{item.reason ?? item.text ?? ''}</span>
                      </span>
                      {item.at && <span className="shrink-0 font-mono text-[11px] text-muted">{formatTime(item.at)}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <GlowButton variant="ghost" className="mt-3 w-full justify-center" onClick={() => onNavigate('conversations')}>
              {t('Voir toutes les conversations')}
            </GlowButton>
          </div>
        </div>

        {/* Recent activity */}
        <div className="card" style={{ padding: 18 }}>
          <h2 className="text-[12.5px] font-semibold text-muted">{t('Activité récente')}</h2>
          {loading ? (
            <div className="mt-4 space-y-2" aria-busy>
              {[0, 1, 2].map((i) => <div key={i} className="skel h-[14px] w-full" />)}
            </div>
          ) : activity.length === 0 ? (
            <p className="mt-3 text-[13px] leading-[1.7] text-muted">{t('Aucune activité pour le moment.')}</p>
          ) : (
            <ul className="mt-3 space-y-2">
              {activity.slice(0, 6).map((a, i) => (
                <li key={a.id ?? i} className="flex items-baseline gap-3 text-[13px] leading-[1.6] text-ink-2">
                  <span className="min-w-0 flex-1">{a.text ?? ''}</span>
                  {(a.at ?? a.createdAt) && <span className="shrink-0 font-mono text-[11px] text-muted">{formatTime(a.at ?? a.createdAt!)}</span>}
                </li>
              ))}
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
