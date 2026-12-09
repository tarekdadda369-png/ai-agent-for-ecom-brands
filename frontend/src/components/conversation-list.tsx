import { memo } from 'react'
import { usePreferences } from '@/lib/i18n'
import { cn } from '@/lib/utils'
import { PlatformIcon, type Platform } from '@/components/brand-icons'
import type { ConversationMode, ConversationView } from '@/lib/data'

function initials(name: string | null) {
  if (!name) return '?'
  return name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()
}

export function ChannelTabs({
  channels,
  active,
  onChange,
}: {
  channels: { platform: Platform; label: string; count?: number }[]
  active: Platform
  onChange: (platform: Platform) => void
}) {
  return (
    <div className="flex gap-1 overflow-x-auto rounded-[14px] border border-line bg-white/[0.03] p-1" role="tablist">
      {channels.map(({ platform, label }) => (
        <button
          key={platform}
          role="tab"
          aria-selected={platform === active}
          onClick={() => onChange(platform)}
          className={cn(
            'flex min-h-11 min-w-fit flex-1 items-center justify-center gap-[7px] rounded-[10px] border px-2 py-2 text-[13px] leading-none transition-all duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
            platform === active
              ? 'border-line-strong bg-gradient-to-b from-white/[0.09] to-white/[0.03] font-semibold text-ink shadow-[0_2px_14px_rgba(0,0,0,0.3),0_1px_0_rgba(255,255,255,0.07)_inset]'
              : 'border-transparent font-medium text-muted hover:text-ink-2',
          )}
        >
          <PlatformIcon
            platform={platform}
            className="block h-4 w-4 shrink-0"
          />
          <span className="block translate-y-px whitespace-nowrap leading-none">{label}</span>
        </button>
      ))}
    </div>
  )
}

export function RowSkeletons() {
  return (
    <div className="flex-1 space-y-1 overflow-hidden px-2 py-2" aria-busy>
      {[38, 30, 44, 26, 40, 34].map((w, i) => (
        <div key={i} className="flex items-center gap-3 rounded-[14px] p-3">
          <div className="skel h-[38px] w-[38px] shrink-0 rounded-full" />
          <div className="flex-1">
            <div className="skel mb-2 h-[11px]" style={{ width: `${w}%` }} />
            <div className="skel h-[9px]" style={{ width: `${Math.min(w * 2, 88)}%` }} />
          </div>
        </div>
      ))}
    </div>
  )
}

// Memoized: search typing re-renders only rows whose data changed, not every panel.
export const ConversationList = memo(function ConversationList({
  conversations,
  selectedId,
  onSelect,
  loading,
  emptySearch = false,
  channel,
  comingSoon = false,
}: {
  conversations: (ConversationView & { unread?: boolean })[]
  selectedId: string | null
  onSelect: (id: string) => void
  loading: boolean
  emptySearch?: boolean
  channel: { label: string; icon: 'instagram' | 'messenger' | 'whatsapp' | 'facebook' }
  comingSoon?: boolean
}) {
  const { t, formatTime } = usePreferences()
  if (loading) return <RowSkeletons />
  if (comingSoon) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 pb-8 text-center">
        <div className="mb-2 grid h-[52px] w-[52px] place-items-center rounded-full border border-line bg-white/[0.03]">
          <PlatformIcon platform={channel.icon} className="h-6 w-6 opacity-50" />
        </div>
        <span className="rounded-full border border-amber-line bg-amber-soft px-2.5 py-px font-mono text-[10.5px] uppercase tracking-[0.08em] text-amber">
          {t('Bientôt disponible')}
        </span>
        <b className="text-[14px] font-semibold">{channel.label}</b>
        <p className="text-[13px] leading-[1.7] text-muted">
          {t('Ce canal sera disponible prochainement. Instagram est actif dès maintenant.')}
        </p>
      </div>
    )
  }
  if (conversations.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 pb-8 text-center">
        <div className="mb-2 grid h-[52px] w-[52px] place-items-center rounded-full border border-line bg-white/[0.03]">
          <PlatformIcon platform={channel.icon} className="h-6 w-6 opacity-50" />
        </div>
        <b className="text-[14px] font-semibold">
          {emptySearch ? t('Aucun résultat') : t('Aucune conversation {channel}', { channel: channel.label })}
        </b>
        <p className="text-[13px] leading-[1.7] text-muted">
          {emptySearch
            ? t('Essayez un autre nom ou un autre message.')
            : t("Dès qu'un client vous écrira, la conversation apparaîtra ici automatiquement.")}
        </p>
      </div>
    )
  }
  return (
    <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-2">
      {conversations.map((c) => (
        <button
          key={c.id}
          onClick={() => onSelect(c.id)}
          className={cn(
            'flex w-full items-center gap-3 rounded-[14px] border p-3 text-left transition-colors duration-200',
            c.id === selectedId
              ? 'border-line-strong bg-gradient-to-br from-white/[0.065] to-white/[0.02] light:from-black/[0.04] light:to-transparent'
              : 'border-transparent hover:bg-white/[0.03] light:hover:bg-black/[0.03]',
          )}
        >
          <span className="grid h-[38px] w-[38px] shrink-0 place-items-center rounded-full border border-line bg-gradient-to-br from-white/[0.09] to-white/[0.03] light:from-black/[0.05] light:to-black/[0.01] text-[12px] font-semibold text-ink-2" dir="ltr">
            {initials(c.contactName)}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2">
              <span className={cn('truncate text-[13.5px] font-semibold', c.unread && 'font-bold')}>{c.contactName ?? t('Inconnu')}</span>
              <span className="ms-auto shrink-0 font-mono text-[10.5px] tracking-[0.02em] text-muted">{c.lastMessageAt ? formatTime(c.lastMessageAt) : ''}</span>
            </span>
            <span dir="auto" className="mt-[2px] block truncate text-start text-[13px] text-muted">
              {c.lastMessage ?? '-'}
            </span>
          </span>
          <span className="flex shrink-0 flex-col items-end gap-1.5">
            {c.unread ? <span className="h-[7px] w-[7px] rounded-full bg-accent shadow-[0_0_8px_rgba(103,199,232,0.9)]" /> : null}
            <ModeChip mode={c.mode} label={c.mode === 'human' ? t('Humain') : t('Pause')} />
          </span>
        </button>
      ))}
    </div>
  )
})

function ModeChip({ mode, label }: { mode: ConversationMode; label: string }) {
  if (mode === 'ai') return null // AI is the quiet default — only exceptions get a chip
  return (
    <span
      className={cn(
        'rounded-full border px-2 py-[2px] text-[10.5px] font-semibold tracking-[0.03em]',
        mode === 'human' && 'border-amber-line bg-amber-soft text-amber',
        mode === 'paused' && 'border-line bg-white/[0.04] text-muted',
      )}
    >
      {label}
    </span>
  )
}
