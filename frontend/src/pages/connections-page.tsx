import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { AlertTriangle, ArrowDownToLine, RefreshCw, Check, Clock3 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { PlatformIcon } from '@/components/brand-icons'
import { GlowButton } from '@/components/ui/glow-button'
import { ApiErrorState, DemoBadge } from '@/components/api-error'
import {
  ApiError,
  refreshConnectionToken,
  setConnectionCapability,
  startMetaOAuth,
  type ConnectionView,
  type Platform,
  type Snapshot,
} from '@/lib/data'

const PLATFORM_LABEL: Record<Platform, string> = {
  instagram: 'Instagram',
  messenger: 'Page Facebook',
  whatsapp: 'WhatsApp',
  facebook: 'Page Facebook',
}

const PLATFORM_DESC: Record<Platform, string> = {
  instagram: 'Compte professionnel Instagram — messages privés et commentaires.',
  messenger: 'Page Facebook — messages et commentaires sur les publications.',
  whatsapp: 'Numéro WhatsApp Business — messages uniquement.',
  facebook: 'Page Facebook — messages et commentaires sur les publications.',
}

const CAPABILITY_LABEL = { messages: 'Messages', comments: 'Commentaires' } as const
const connReady = (connection: ConnectionView) => connection.ready

function activityLabel(connection: ConnectionView, t: (key: string, variables?: Record<string, string | number>) => string, formatDate: (value: string | Date, options?: Intl.DateTimeFormatOptions) => string) {
  const iso = connection.lastSuccessAt ?? connection.lastErrorAt
  if (!iso) return t('Jamais connecté')
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const minutes = Math.max(1, Math.round((Date.now() - date.getTime()) / 60000))
  if (minutes < 60) return t('Dernière activité il y a {count} min', { count: minutes })
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('Dernière activité il y a {count} h', { count: hours })
  return t('Dernière activité le {date}', { date: formatDate(date, { day: 'numeric', month: 'long' }) })
}

function Toggle({ checked, disabled, label, onChange }: { checked: boolean; disabled: boolean; label: string; onChange: (value: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative flex h-11 w-12 shrink-0 items-center outline-none',
        disabled && 'cursor-not-allowed opacity-45',
      )}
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

function CapabilityLine({
  connection,
  capability,
  enabled,
  available,
  permissionStatus,
  onToggle,
}: {
  connection: ConnectionView
  capability: 'messages' | 'comments'
  enabled: boolean
  available: boolean
  permissionStatus: ConnectionView['capabilities'][number]['permissionStatus']
  onToggle: (v: boolean) => void
}) {
  const active = connection.status === 'active'
  const { t } = usePreferences()
  const checked = enabled && connReady(connection)
  const disabled = !active || !connReady(connection) || !available
  return (
    <div className="flex items-center justify-between gap-3 py-[7px]">
      <span className={cn('text-[13px] font-medium', active && available ? 'text-ink-2' : 'text-muted')}>
        {t(CAPABILITY_LABEL[capability])}
      </span>
      {!available ? (
        <span className="flex flex-wrap items-center justify-end gap-2">
          <span title={t(permissionStatus === 'pending_review' ? 'En attente de validation Meta' : 'Reconnexion requise')} className="inline-flex items-center gap-1.5 rounded-full border border-amber-line bg-amber-soft px-2 py-[3px] text-[11px] font-semibold text-amber">
            {permissionStatus === 'pending_review' && <Clock3 className="h-3 w-3 shrink-0" />}
            {t(permissionStatus === 'pending_review' ? 'En attente Meta' : 'Reconnexion')}
          </span>
          <Toggle checked={false} onChange={() => {}} disabled label={`${t(CAPABILITY_LABEL[capability])} — ${PLATFORM_LABEL[connection.platform]}`} />
        </span>
      ) : (
        <Toggle
          checked={checked}
          onChange={onToggle}
          disabled={disabled}
          label={`${t(CAPABILITY_LABEL[capability])} — ${PLATFORM_LABEL[connection.platform]}`}
        />
      )}
    </div>
  )
}

export function ConnectionsPage({ snapshot, snapshotError, onRetry }: { snapshot: Snapshot | null; snapshotError: boolean; onRetry: () => void }) {
  const [local, setLocal] = useState<ConnectionView[] | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [refreshingId, setRefreshingId] = useState<string | null>(null)
  const { t, formatDate } = usePreferences()

  useEffect(() => setLocal(snapshot?.connections ?? null), [snapshot])

  const connections = local ?? []
  const connectedPlatforms = new Set(connections.map((x) => x.platform))
  const unconnected = (['instagram', 'messenger', 'whatsapp'] as Platform[]).filter((p) => !connectedPlatforms.has(p))

  const showNotice = (message: string) => {
    setNotice(message)
    setTimeout(() => setNotice(null), 6000)
  }

  const handleCapability = async (connectionId: string, capability: 'messages' | 'comments', enabled: boolean) => {
    const previous = local
    setLocal((prev) =>
      (prev ?? []).map((x) =>
        x.id === connectionId
          ? { ...x, capabilities: x.capabilities.map((c) => (c.capability === capability ? { ...c, enabled } : c)) }
          : x,
      ),
    )
    const ok = await setConnectionCapability(connectionId, capability, enabled)
    if (!ok) {
      // Revert — never pretend a failed toggle worked.
      setLocal(previous)
      showNotice(t('La modification n’a pas pu être enregistrée — réessayez.'))
    }
  }

  const handleConnect = async (platform: Platform) => {
    if (platform !== 'instagram') {
      showNotice(t('Bientôt disponible — WhatsApp et Messenger arrivent prochainement.'))
      return
    }
    try {
      const authorizationUrl = await startMetaOAuth('instagram')
      location.assign(authorizationUrl)
    } catch (err) {
      // Surface the real cause instead of a generic message: a missing
      // IG_APP_ID on the server is a setup fix, not a retry.
      const detail = err instanceof ApiError ? err.message : ''
      showNotice(
        detail === 'missing_ig_app_id'
          ? 'IG_APP_ID is missing — add it in Render → Environment.'
          : t('Échec de la connexion — réessayez.'),
      )
    }
  }

  // Manual token renewal ("Refresh now"). Updates the card in place so the
  // new expiry shows immediately — no page reload, no fake state.
  const handleRefresh = async (connectionId: string) => {
    setRefreshingId(connectionId)
    const result = await refreshConnectionToken(connectionId)
    setRefreshingId(null)
    if (result.ok) {
      setLocal((prev) =>
        (prev ?? []).map((x) =>
          x.id === connectionId
            ? { ...x, daysLeft: result.daysLeft, lastRefreshedAt: new Date().toISOString(), ready: true, status: 'active' as const, readinessNote: null }
            : x,
        ),
      )
      showNotice(t('Jeton renouvelé — expire dans {count} j', { count: result.daysLeft }))
      return
    }
    if (result.error === 'too_soon') {
      showNotice(t('Jeton encore récent — réessayez plus tard.'))
      return
    }
    if (result.error === 'token_expired') {
      setLocal((prev) =>
        (prev ?? []).map((x) =>
          x.id === connectionId
            ? { ...x, ready: false, status: 'error' as const, readinessNote: 'Token expired — reconnect Instagram.' }
            : x,
        ),
      )
      showNotice(t('Jeton expiré — reconnectez Instagram'))
      return
    }
    showNotice(t('Le renouvellement a échoué — réessayez.'))
  }

  if (snapshotError) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <ApiErrorState onRetry={onRetry} />
      </section>
    )
  }

  if (snapshot === null) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <div className="mx-auto grid w-full max-w-[1080px] flex-1 auto-rows-min grid-cols-1 content-start gap-5 px-4 py-7 sm:px-6 2xl:px-0 md:grid-cols-2 xl:grid-cols-3" aria-busy>
          {[0, 1, 2].map((i) => (
            <div key={i} className="card flex flex-col gap-3">
              <div className="skel h-11 w-11 rounded-[13px]" />
              <div className="skel h-[11px] w-1/2" />
              <div className="skel h-[9px] w-[85%]" />
            </div>
          ))}
        </div>
      </section>
    )
  }

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
      <div className="border-b border-line pb-6 pt-6">
        {/* One shared container: header text, notice and cards all start on the same left edge. */}
        <div className="mx-auto flex max-w-[1080px] flex-wrap items-end justify-between gap-4 px-4 sm:px-6 2xl:px-0">
          <div className="max-w-[620px]">
            <h1 className="text-[17px] font-semibold tracking-[-0.02em]">{t('Connexions')}</h1>
            <p className="mt-1.5 text-[13px] leading-[1.7] text-muted">
              {t("Vos comptes reliés au système. Un compte connecté n'active pas forcément toutes les fonctions - chaque possibilité se gère séparément, et vos identifiants restent toujours sur nos serveurs.")}
            </p>
          </div>
          <div className="flex items-center gap-2.5 pb-0.5">
            <DemoBadge />
            <span className="rounded-full border border-line-strong bg-white/[0.04] light:bg-transparent px-3 py-1 text-[12px] font-semibold text-ink-2">
              {t('{active} / {total} comptes connectés', { active: connections.filter((x) => x.status === 'active').length, total: connections.length + unconnected.length })}
            </span>
          </div>
        </div>
      </div>

      {notice && (
        <div className="mx-auto mt-4 w-full max-w-[1080px] px-4 sm:px-6 2xl:px-0">
          <div role="status" className="flex items-center gap-2 rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[13px] text-amber-ink">
            <Check className="h-3.5 w-3.5 shrink-0" />
            {notice}
          </div>
        </div>
      )}

      <div className="mx-auto grid w-full max-w-[1080px] flex-1 auto-rows-min grid-cols-1 content-start gap-5 px-4 py-7 sm:px-6 2xl:px-0 md:grid-cols-2 xl:grid-cols-3">
        {connections.map((conn) => (
          <motion.article
            key={conn.id}
            layout
            className="card flex h-full flex-col"
            style={{ padding: 18 }}
          >
            <div className="flex items-center gap-3">
              <span className="grid h-11 w-11 place-items-center rounded-[13px] border border-line bg-white/[0.04] light:bg-black/[0.04] light:bg-black/[0.04]">
                <PlatformIcon platform={conn.platform} className="h-6 w-6" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-[14.5px] font-semibold">{conn.externalAccountName ?? PLATFORM_LABEL[conn.platform]}</h2>
                <p className="truncate font-mono text-[11.5px] text-muted">
                  {String(conn.metadata?.username ?? conn.metadata?.display_phone_number ?? conn.externalAccountId)}
                </p>
              </div>
              <span className="flex shrink-0 flex-col items-end gap-1.5">
                <span
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-[3px] text-[11px] font-semibold',
                    conn.status === 'active'
                      ? 'border-accent-line bg-accent-soft text-accent-ink'
                      : 'border-amber-line bg-amber-soft text-amber',
                  )}
                >
                  <span className={cn('h-[5px] w-[5px] rounded-full', conn.status === 'active' ? 'bg-accent shadow-[0_0_6px_rgba(103,199,232,0.9)]' : 'bg-amber')} />
                  {t(conn.status === 'active' ? 'Connecté' : 'À vérifier')}
                </span>
                {conn.status === 'active' && (
                  conn.ready ? (
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-accent-line bg-accent-soft px-2.5 py-[2px] text-[10.5px] font-semibold text-accent-ink">
                      <Check className="h-2.5 w-2.5" />
                      {t('Prêt')}
                    </span>
                  ) : (
                    <span title={conn.readinessNote ?? undefined} className="inline-flex items-center gap-1.5 rounded-full border border-amber-line bg-amber-soft px-2.5 py-[2px] text-[10.5px] font-semibold text-amber">
                      <Clock3 className="h-2.5 w-2.5" />
                      {t('Pas encore prêt')}
                    </span>
                  )
                )}
              </span>
            </div>

            <p className="mt-3 text-[13px] leading-[1.65] text-muted">{t(PLATFORM_DESC[conn.platform].replaceAll('—', '-'))}</p>

            <div className="mt-3 border-t border-line pt-1.5">
              {conn.capabilities.map((cap) => (
                <CapabilityLine
                  key={cap.capability}
                  connection={conn}
                  capability={cap.capability}
                  enabled={cap.enabled}
                  available={cap.available}
                  permissionStatus={cap.permissionStatus}
                  onToggle={(v) => handleCapability(conn.id, cap.capability, v)}
                />
              ))}
            </div>

            {conn.platform === 'instagram' && conn.daysLeft !== null && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3">
                <span
                  className={cn(
                    'flex min-h-11 items-center gap-1.5 text-[12.5px] font-medium',
                    conn.daysLeft < 0 ? 'text-amber' : conn.daysLeft < 7 ? 'text-amber' : 'text-muted',
                  )}
                >
                  {conn.daysLeft < 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <RefreshCw className="h-3.5 w-3.5 shrink-0" />
                  )}
                  {conn.daysLeft < 0
                    ? t('Jeton expiré — reconnectez Instagram')
                    : conn.daysLeft < 7
                      ? t('Expire dans {count} j — renouvellement automatique', { count: conn.daysLeft })
                      : t('Le jeton se renouvelle automatiquement · expire dans {count} j', { count: conn.daysLeft })}
                </span>
                {conn.daysLeft >= 0 && (
                  <button
                    type="button"
                    disabled={refreshingId === conn.id}
                    onClick={() => handleRefresh(conn.id)}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-line px-3 text-[12.5px] font-semibold text-ink-2 transition-opacity disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <RefreshCw className={cn('h-3.5 w-3.5 shrink-0', refreshingId === conn.id && 'animate-spin')} />
                    {t(refreshingId === conn.id ? 'Actualisation…' : 'Actualiser maintenant')}
                  </button>
                )}
              </div>
            )}

            <div className="mt-auto border-t border-line pt-3">
              <span className="block font-mono text-[10.5px] text-muted">
                {conn.status === 'active' && !conn.ready && conn.readinessNote ? conn.readinessNote : activityLabel(conn, t, formatDate)}
              </span>
              {conn.platform === 'instagram' && (
                <span className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
                  <GlowButton variant="amber" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => handleConnect(conn.platform)}>
                    {/* "Reconnect" only when an Instagram account was actually
                        linked before (the OAuth callback saved its @username).
                        Before that, the button must say "Connect" — the card
                        exists because this is a single-store panel, not
                        because an account is connected. */}
                    {t(conn.metadata?.username ? 'Reconnecter' : 'Connecter')}
                  </GlowButton>
                </span>
              )}
            </div>
          </motion.article>
        ))}

        {unconnected.map((platform) => (
          <motion.article key={platform} layout className="card flex flex-col items-center justify-center border-dashed py-10 text-center" style={{ padding: 24 }}>
            <span className="grid h-12 w-12 place-items-center rounded-[14px] border border-line bg-white/[0.03]">
              <PlatformIcon platform={platform} className="h-6 w-6 opacity-40 [filter:grayscale(0.4)]" />
            </span>
            <h2 className="mt-3 text-[14px] font-semibold">{PLATFORM_LABEL[platform]}</h2>
            <p className="mt-1 max-w-[250px] text-[13px] leading-[1.65] text-muted">{t(PLATFORM_DESC[platform].replaceAll('—', '-'))}</p>
            {platform === 'instagram' ? (
              <GlowButton variant="accent" className="mt-4" icon={<ArrowDownToLine className="h-3.5 w-3.5" />} onClick={() => handleConnect(platform)}>
                {t('Connecter Instagram')}
              </GlowButton>
            ) : (
              <span className="mt-4 inline-flex items-center rounded-full border border-amber-line bg-amber-soft px-2.5 py-1 text-[11px] font-semibold text-amber">
                {t('Bientôt disponible')}
              </span>
            )}
          </motion.article>
        ))}
      </div>
    </section>
  )
}
