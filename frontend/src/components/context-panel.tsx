import { memo } from 'react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { PlatformIcon, type Platform } from '@/components/brand-icons'
import type { ContactSummary } from '@/lib/data'

/**
 * Generic contact/conversation panel — the right side of a conversation.
 * Only client-agnostic information lives here (identity, channel, assignment,
 * status, notes). Niche data would arrive later through `customFields`
 * (extension slot) or a separate niche module — never hardcoded in the core.
 *
 * NOTE: the Note / Relance / Urgent / Assigner action buttons were removed —
 * they had no handlers and did nothing.
 */
export const ContactPanel = memo(function ContactPanel({ contact }: { contact: ContactSummary | null }) {
  const { t, formatDate } = usePreferences()
  const activityLabel = (iso: string | null) => {
    if (!iso) return '-'
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return iso
    const minutes = Math.max(1, Math.round((Date.now() - date.getTime()) / 60000))
    if (minutes < 60) return t('il y a {count} min', { count: minutes })
    const hours = Math.round(minutes / 60)
    if (hours < 24) return t('il y a {count} h', { count: hours })
    return t('le {date}', { date: formatDate(date, { day: 'numeric', month: 'long' }) })
  }
  return (
    <aside className="hidden min-h-0 min-w-0 overflow-y-auto border-l border-line bg-white/[0.006] px-3.5 py-4 xl:block">
      {contact ? (
        <>
          <section className="card mb-3">
            <h2 className="text-[12.5px] font-semibold text-muted">{t('Contact')}</h2>
            <div className="mb-3 mt-2.5 flex items-center gap-3">
              <span className="grid h-11 w-11 place-items-center rounded-full border border-line bg-gradient-to-br from-white/[0.09] to-white/[0.03] light:from-black/[0.05] light:to-black/[0.01] text-[13px] font-semibold text-ink-2">
                {contact.name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()}
              </span>
              <div className="min-w-0">
                <p className="truncate text-[14px] font-semibold">{contact.name}</p>
                <p className="mt-0.5 flex items-center gap-1.5 text-[12px] capitalize text-muted">
                  <PlatformIcon platform={contact.platform as Platform} className="h-3 w-3" />
                  {contact.platform}
                </p>
              </div>
            </div>
            <dl className="grid grid-cols-[1fr_auto] gap-x-2.5 gap-y-[7px] text-[13px]">
              <dt className="text-muted">{t('Compte relié')}</dt>
              <dd className="max-w-[170px] truncate text-end font-medium text-ink">{contact.connectedAccount}</dd>
              <dt className="text-muted">{t('Dernière activité')}</dt>
              <dd className="text-end font-medium text-ink">{activityLabel(contact.lastActivity)}</dd>
              <dt className="text-muted">{t('Opérateur assigné')}</dt>
              <dd className={cn('text-end font-medium', contact.assignedOperator ? 'text-ink' : 'font-normal text-faint')}>
                {contact.assignedOperator ?? t('Non assigné')}
              </dd>
              <dt className="text-muted">{t('Statut')}</dt>
              <dd className="text-end">
                <span
                  className={cn(
                    'inline-block rounded-full border px-2.5 py-[2px] text-[11.5px] font-semibold',
                    contact.status === 'open'
                      ? 'border-accent-line bg-accent-soft text-accent-ink'
                      : 'border-line-strong bg-white/[0.05] text-ink-2',
                  )}
                >
                  {contact.status === 'open' ? t('Conversation ouverte') : t('Conversation fermée')}
                </span>
              </dd>
            </dl>
          </section>

          {contact.customFields.length > 0 && (
            <section className="card mb-3">
              <h2 className="text-[12.5px] font-semibold text-muted">{t('Champs personnalisés')}</h2>
              <dl className="mt-2.5 grid grid-cols-[1fr_auto] gap-x-2.5 gap-y-[7px] text-[13px]">
                {contact.customFields.map(({ label, value }) => (
                  <div key={label}>
                    <dt className="text-muted">{label}</dt>
                    <dd className="text-right font-medium text-ink">{value}</dd>
                  </div>
                ))}
              </dl>
            </section>
          )}

          <section className="card">
            <h2 className="text-[12.5px] font-semibold text-muted">{t('Notes internes')}</h2>
            {contact.notes.length > 0 ? (
              contact.notes.map((n, i) => (
                <div key={i} className="mt-2 border-s-2 border-amber-line ps-3 first:mt-1">
                  <p className="text-[13px] leading-[1.65] text-ink-2">{n.text}</p>
                  <p className="mt-1.5 font-mono text-[11.5px] tracking-[0.02em] text-muted">
                    <b className="font-medium text-ink-2">{n.author}</b> · {n.at}
                  </p>
                </div>
              ))
            ) : (
              <p className="mt-2 text-[13px] leading-[1.7] text-muted">{t('Aucune note pour le moment.')}</p>
            )}
          </section>
        </>
      ) : (
        <>
          <section className="card mb-3">
            <h2 className="text-[12.5px] font-semibold text-muted">{t('Contact')}</h2>
            <p className="mt-2 text-[13px] leading-[1.7] text-muted">
              {t('Les détails du contact et de la conversation apparaîtront ici.')}
            </p>
          </section>
          <section className="card">
            <h2 className="text-[12.5px] font-semibold text-muted">{t('Notes internes')}</h2>
            <p className="mt-2 text-[13px] leading-[1.7] text-muted">{t('Aucune note pour le moment.')}</p>
          </section>
        </>
      )}
    </aside>
  )
})
