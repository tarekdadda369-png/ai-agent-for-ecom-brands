import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, LogOut, Moon, Sun } from 'lucide-react'
import { cn } from '@/lib/utils'
import { getTimezoneOffsetLabel, usePreferences, type Locale } from '@/lib/i18n'
import { logout, type Me } from '@/lib/data'

/**
 * Branded dropdown for the two workspace selects. The native <select> popup
 * cannot be styled on Windows, so this listbox renders the Noir Glass panel
 * with the Glacier highlight. Keyboard + click-outside included.
 */
function Select({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(() => Math.max(0, options.findIndex((o) => o.value === value)))
  const rootRef = useRef<HTMLDivElement>(null)
  const current = options.find((o) => o.value === value)

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])

  const commit = (index: number) => {
    onChange(options[index].value)
    setOpen(false)
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (!open) {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        setOpen(true)
      }
      return
    }
    if (event.key === 'Escape') setOpen(false)
    if (event.key === 'ArrowDown') { event.preventDefault(); setActiveIndex((i) => Math.min(options.length - 1, i + 1)) }
    if (event.key === 'ArrowUp') { event.preventDefault(); setActiveIndex((i) => Math.max(0, i - 1)) }
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); commit(activeIndex) }
  }

  return (
    <div ref={rootRef} className="relative" onKeyDown={onKeyDown}>
      <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{label}</span>
      <button
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => setOpen((v) => !v)}
        className="relative flex min-h-11 w-full items-center rounded-xl border border-line bg-white/[0.03] py-2.5 pe-10 ps-3.5 text-[13px] text-ink transition-colors hover:border-line-strong light:bg-white/70"
      >
        <span className="truncate">{current?.label}</span>
        <ChevronDown aria-hidden className={cn('pointer-events-none absolute end-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted transition-transform duration-200', open && 'rotate-180')} />
      </button>
      {open && (
        <ul
          role="listbox"
          aria-label={label}
          className="absolute start-0 end-0 top-full z-20 mt-2 overflow-hidden rounded-xl border border-line-strong bg-panel p-1.5 shadow-[0_16px_40px_rgba(0,0,0,0.35)]"
        >
          {options.map((option, index) => {
            const selected = option.value === value
            return (
              <li key={option.value}>
                <button
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => commit(index)}
                  className={cn(
                    'flex min-h-10 w-full items-center justify-between gap-2 rounded-lg px-3 text-[13px] transition-colors',
                    selected
                      ? 'bg-accent font-semibold text-[#06222e]'
                      : index === activeIndex
                        ? 'bg-accent-soft text-ink'
                        : 'text-ink-2',
                  )}
                >
                  <span className="truncate">{option.label}</span>
                  {selected && <Check aria-hidden className="h-3.5 w-3.5 shrink-0" strokeWidth={2.5} />}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

function ReadOnlyRow({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{label}</span>
      <span className="flex min-h-11 items-center rounded-xl border border-line bg-white/[0.03] px-3.5 py-2.5 text-[13px] text-ink light:bg-white/70">
        {value ?? '—'}
      </span>
    </div>
  )
}

export function SettingsPage({ me, onLoggedOut }: { me: Me | null; onLoggedOut: () => void }) {
  const { locale, setLocale, timezone, setTimezone, theme, toggleTheme, t } = usePreferences()
  const [announcement, setAnnouncement] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)
  const timezoneOptions = ['Africa/Algiers', 'Europe/Paris'].map((value) => ({
    value,
    label: `${t(value === 'Africa/Algiers' ? 'Alger' : 'Paris')} (${getTimezoneOffsetLabel(value, locale)})`,
  }))

  const handleLogout = async () => {
    if (loggingOut) return
    setLoggingOut(true)
    await logout()
    onLoggedOut()
  }

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
      <div className="border-b border-line px-4 pb-6 pt-6 sm:px-6 2xl:px-0">
        <div className="mx-auto max-w-[720px]">
          <h1 className="text-[17px] font-semibold tracking-[-0.02em]">{t('Paramètres')}</h1>
          <p className="mt-1.5 text-[13px] leading-[1.7] text-muted">
            {t("Les informations de votre espace. Le comportement de l'automatisation est configuré avec notre équipe - demandez-nous toute modification.")}
          </p>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[720px] space-y-4 px-4 py-7 sm:px-6 2xl:px-0">
        <div className="card">
          <h2 className="text-[12.5px] font-semibold text-muted">{t('Espace de travail')}</h2>
          <div className="mt-3 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <ReadOnlyRow label={t("Nom de l'entreprise")} value={me?.workspaceName} />
            <ReadOnlyRow label={t('Email de contact')} value={me?.userEmail} />
            <Select
              label={t("Langue de l'interface")}
              value={locale}
              onChange={(value) => {
                setLocale(value as Locale)
                setAnnouncement(t('Langue de l’interface mise à jour'))
              }}
              options={[
                { value: 'fr', label: t('Français') },
                { value: 'ar', label: t('العربية') },
                { value: 'en', label: t('English') },
              ]}
            />
            <Select label={t('Fuseau horaire')} value={timezone} onChange={(value) => { setTimezone(value); setAnnouncement(t('Fuseau horaire mis à jour')) }} options={timezoneOptions} />
          </div>
        </div>

        <div className="card">
          <h2 className="text-[12.5px] font-semibold text-muted">{t('Mon compte')}</h2>
          <div className="mt-3 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <ReadOnlyRow label={t('Nom')} value={me?.userName} />
            <ReadOnlyRow label={t('Email')} value={me?.userEmail} />
            <div>
              <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Rôle')}</span>
              <span className="inline-block rounded-full border border-accent-line bg-accent-soft px-3 py-1.5 text-[12px] font-semibold text-accent-ink">{me?.role ? t(me.role) : t('Propriétaire')}</span>
            </div>
            <div>
              <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Apparence')}</span>
              <button onClick={() => { toggleTheme(); setAnnouncement(theme === 'dark' ? t('Thème clair') : t('Thème sombre')) }} className="flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] px-3.5 py-2.5 text-start text-[13px] text-ink transition-colors hover:border-line-strong light:bg-white/70">
                {theme === 'dark' ? <Sun className="h-4 w-4 shrink-0 text-muted" /> : <Moon className="h-4 w-4 shrink-0 text-muted" />}
                {theme === 'dark' ? t('Thème sombre - passer en clair') : t('Thème clair - passer en sombre')}
              </button>
            </div>
          </div>
        </div>

        <div className="card flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-[12.5px] font-semibold text-muted">{t('Session')}</h2>
            <p className="mt-1 text-[12.5px] text-muted">{t('Déconnecter cet appareil. Vos données restent intactes.')}</p>
          </div>
          <button
            onClick={() => void handleLogout()}
            className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2 text-[12.5px] font-semibold text-amber transition-transform active:scale-[0.97]"
          >
            <LogOut className="h-3.5 w-3.5" />
            {loggingOut ? t('Chargement…') : t('Se déconnecter')}
          </button>
        </div>
      </div>
    </section>
  )
}
