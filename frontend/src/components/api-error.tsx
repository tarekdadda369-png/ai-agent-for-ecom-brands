import { TriangleAlert } from 'lucide-react'
import { usePreferences } from '@/lib/i18n'
import { GlowButton } from '@/components/ui/glow-button'
import { DEMO_MODE } from '@/lib/data'

/**
 * Full-page error / empty state shown when the API is unreachable or returns
 * an error. Never falls back to demo data — the user sees the failure and
 * can retry. In DEMO_MODE (explicit build flag only) the badge is shown.
 */
export function ApiErrorState({ onRetry }: { onRetry?: () => void }) {
  const { t } = usePreferences()
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-8 py-16 text-center">
      <div className="mb-1 grid h-[52px] w-[52px] place-items-center rounded-full border border-amber-line bg-amber-soft text-amber">
        <TriangleAlert className="h-6 w-6" strokeWidth={1.7} />
      </div>
      <b className="text-[15px] font-semibold">{t('Erreur')}</b>
      <p className="max-w-[360px] text-[13px] leading-[1.7] text-muted">
        {t('Impossible de charger les données. Vérifiez la connexion au serveur puis réessayez.')}
      </p>
      {onRetry && (
        <GlowButton variant="accent" onClick={onRetry} className="mt-1">
          {t('Réessayer')}
        </GlowButton>
      )}
    </div>
  )
}

export function DemoBadge() {
  const { t } = usePreferences()
  if (!DEMO_MODE) return null
  return (
    <span
      title={t('Données de démonstration')}
      className="rounded-full border border-amber-line bg-amber-soft px-2.5 py-px font-mono text-[10.5px] uppercase tracking-[0.08em] text-amber"
    >
      {t('démo')}
    </span>
  )
}
