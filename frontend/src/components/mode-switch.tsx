import { motion, useReducedMotion } from 'framer-motion'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import type { ConversationMode } from '@/lib/data'

const OPTIONS: { key: ConversationMode; label: string }[] = [
  { key: 'ai', label: 'IA' },
  { key: 'human', label: 'Humain' },
  { key: 'paused', label: 'Pause' },
]

export function ModeSwitch({
  mode,
  onChange,
}: {
  mode: ConversationMode
  onChange: (mode: ConversationMode) => void
}) {
  const { t } = usePreferences()
  const reduceMotion = useReducedMotion()
  const tone = mode === 'ai' ? 'accent' : mode === 'human' ? 'amber' : 'neutral'

  return (
    <div
      role="tablist"
      aria-label={t('Mode de la conversation')}
      className="relative isolate inline-grid shrink-0 grid-cols-3 rounded-[14px] border border-line-strong bg-black/20 p-1 shadow-[inset_0_1px_0_rgba(255,255,255,0.045),0_8px_24px_rgba(0,0,0,0.18)] backdrop-blur-md light:bg-white/60"
    >
      {OPTIONS.map(({ key, label }) => {
        const active = mode === key
        return (
          <button
            key={key}
            role="tab"
            aria-selected={active}
            onClick={() => onChange(key)}
            className={cn(
              'relative z-[1] min-h-9 min-w-[72px] rounded-[10px] px-3 text-[12.5px] font-semibold transition-colors duration-200',
              active
                ? tone === 'accent'
                  ? 'text-accent-ink'
                  : tone === 'amber'
                    ? 'text-amber-ink'
                    : 'text-ink'
                : 'text-muted hover:text-ink-2',
            )}
          >
            {active && (
              <motion.span
                layoutId="conversation-mode-active"
                aria-hidden
                className={cn(
                  'absolute inset-0 -z-[1] rounded-[10px] border shadow-[inset_0_1px_0_rgba(255,255,255,0.1)]',
                  tone === 'accent' && 'border-accent-line bg-gradient-to-br from-[rgba(103,199,232,0.24)] to-[rgba(103,199,232,0.08)] shadow-[0_6px_20px_rgba(103,199,232,0.14),inset_0_1px_0_rgba(255,255,255,0.12)]',
                  tone === 'amber' && 'border-amber-line bg-gradient-to-br from-[rgba(232,168,84,0.22)] to-[rgba(232,168,84,0.07)] shadow-[0_6px_20px_rgba(232,168,84,0.12),inset_0_1px_0_rgba(255,255,255,0.1)]',
                  tone === 'neutral' && 'border-line-strong bg-gradient-to-br from-white/[0.11] to-white/[0.035] shadow-[0_6px_18px_rgba(0,0,0,0.18),inset_0_1px_0_rgba(255,255,255,0.08)]',
                )}
                transition={reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 430, damping: 34, mass: 0.72 }}
              />
            )}
            <span className="relative">{t(label)}</span>
          </button>
        )
      })}
    </div>
  )
}
