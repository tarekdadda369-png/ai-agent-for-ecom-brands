import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import type { OrderStatus } from '@/lib/data'

/** The statuses the store moves an order through, in workflow order. */
export const ORDER_STATUSES: OrderStatus[] = [
  'new', 'confirmed', 'shipped', 'delivered', 'cancelled', 'refused', 'needs_review', 'needs_human', 'abandoned',
]

const LABELS: Record<OrderStatus, string> = {
  new: 'Nouvelle',
  confirmed: 'Confirmée',
  shipped: 'Expédiée',
  delivered: 'Livrée',
  cancelled: 'Annulée',
  refused: 'Refusée',
  needs_review: 'À vérifier',
  needs_human: 'Humain requis',
  abandoned: 'Abandonnée',
}

type Tone = 'accent' | 'amber' | 'muted'
const TONE: Record<OrderStatus, Tone> = {
  new: 'accent',
  confirmed: 'accent',
  shipped: 'accent',
  delivered: 'accent',
  cancelled: 'muted',
  refused: 'muted',
  abandoned: 'muted',
  needs_review: 'amber',
  needs_human: 'amber',
}

const toneClass: Record<Tone, string> = {
  accent: 'border-accent-line bg-accent-soft text-accent-ink',
  amber: 'border-amber-line bg-amber-soft text-amber-ink',
  muted: 'border-line bg-white/[0.03] text-muted light:bg-black/[0.03]',
}

export function statusLabel(status: string): string {
  return LABELS[status as OrderStatus] ?? status
}

/**
 * A status pill that is also the control: a native <select> styled as a
 * pill, so it works with keyboard, screen readers and phone pickers.
 */
export function OrderStatusSelect({
  value,
  onChange,
  disabled,
}: {
  value: string
  onChange: (next: OrderStatus) => void
  disabled?: boolean
}) {
  const { t } = usePreferences()
  const tone = TONE[value as OrderStatus] ?? 'muted'
  return (
    <select
      value={value}
      disabled={disabled}
      aria-label={t('Statut de la commande')}
      onChange={(e) => onChange(e.target.value as OrderStatus)}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        'h-7 cursor-pointer appearance-none rounded-full border px-2.5 text-[11.5px] font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-accent-line disabled:opacity-60',
        toneClass[tone],
      )}
    >
      {ORDER_STATUSES.map((s) => (
        <option key={s} value={s} className="bg-panel text-ink">{t(LABELS[s])}</option>
      ))}
    </select>
  )
}
