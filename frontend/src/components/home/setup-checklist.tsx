import { Check, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'

export interface SetupStep {
  key: string
  label: string
  hint: string
  done: boolean
  action: string
  onAction: () => void
}

/**
 * "Get set up" card — shown until every step is done, so a new store sees
 * exactly what is missing before the agent can sell for them.
 */
export function SetupChecklist({ steps }: { steps: SetupStep[] }) {
  const { t } = usePreferences()
  const done = steps.filter((s) => s.done).length
  if (done === steps.length) return null
  const next = steps.find((s) => !s.done)

  return (
    <section className="card" style={{ padding: 18 }} aria-labelledby="setup-title">
      <div className="flex items-center justify-between gap-3">
        <h2 id="setup-title" className="text-[13.5px] font-semibold text-ink">{t('Mise en route')}</h2>
        <span className="font-mono text-[12px] text-muted">{t('{done} sur {total}', { done, total: steps.length })}</span>
      </div>
      <div
        className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/[0.06] light:bg-black/[0.06]"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={steps.length}
        aria-valuenow={done}
        aria-label={t('Mise en route')}
      >
        <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <ul className="mt-3 divide-y divide-line">
        {steps.map((s) => {
          const isNext = s === next
          return (
            <li key={s.key} className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-2 py-2.5">
              <span
                aria-hidden
                className={cn(
                  'grid h-6 w-6 shrink-0 place-items-center rounded-full border',
                  s.done ? 'border-accent-line bg-accent text-panel' : 'border-dashed border-line-strong',
                )}
              >
                {s.done && <Check className="h-3.5 w-3.5" strokeWidth={2.6} />}
              </span>
              <span className="min-w-[200px] flex-1">
                <span className={cn('block text-[13.5px] font-medium', s.done ? 'text-muted line-through' : 'text-ink')}>
                  {s.label}
                  <span className="sr-only">{s.done ? ` — ${t('fait')}` : ''}</span>
                </span>
                {!s.done && <span className="block text-[12.5px] leading-[1.55] text-muted">{s.hint}</span>}
              </span>
              {!s.done && (
                <button
                  type="button"
                  onClick={s.onAction}
                  className={cn(
                    'ms-auto inline-flex min-h-9 shrink-0 items-center gap-1 rounded-[10px] border px-3 text-[12.5px] font-semibold transition-colors',
                    isNext
                      ? 'border-accent-line bg-accent-soft text-accent-ink hover:bg-accent/15'
                      : 'border-line text-muted hover:border-line-strong hover:text-ink',
                  )}
                >
                  {s.action}
                  <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" />
                </button>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
