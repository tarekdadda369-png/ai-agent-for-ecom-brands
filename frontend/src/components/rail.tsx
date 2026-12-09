import { Home, MessagesSquare, MessageCircle, Link2, Moon, Sun, Database, Settings, ShoppingBag } from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { BrandLogo } from '@/components/brand-logo'

export type PageKey = 'home' | 'conversations' | 'comments' | 'connections' | 'sources' | 'products' | 'settings'

const ITEMS: { key: PageKey; label: string; icon: typeof MessagesSquare; dot?: boolean }[] = [
  { key: 'home', label: 'Accueil', icon: Home },
  { key: 'conversations', label: 'Conversations', icon: MessagesSquare, dot: true },
  { key: 'comments', label: 'Commentaires', icon: MessageCircle, dot: true },
  { key: 'connections', label: 'Connexions', icon: Link2 },
  { key: 'sources', label: 'Sources de données', icon: Database },
  { key: 'products', label: 'Produits', icon: ShoppingBag },
  { key: 'settings', label: 'Paramètres', icon: Settings },
]

export function Rail({
  active,
  onNavigate,
  user,
}: {
  active: PageKey
  onNavigate: (key: PageKey) => void
  user: { initials: string }
}) {
  const { theme, toggleTheme, t } = usePreferences()

  return (
    <aside className="hidden flex-col items-center gap-2 border-e border-line bg-white/[0.012] py-5 pb-4 light:bg-black/[0.015] lg:flex">
      <div className="mb-3.5 grid h-[38px] w-[38px] place-items-center">
        <BrandLogo className="h-[38px] w-[38px] drop-shadow-[0_0_14px_rgba(103,199,232,0.25)]" />
      </div>
      {ITEMS.map(({ key, label, icon: Icon, dot }) => (
        <button
          key={key}
          aria-label={t(label)}
          title={t(label)}
          aria-current={active === key}
          onClick={() => onNavigate(key)}
          className={cn(
            'relative grid h-[42px] w-[42px] place-items-center rounded-full border transition-all duration-300 ease-[cubic-bezier(0.34,1.4,0.64,1)]',
            active === key
              ? 'border-accent-line bg-gradient-to-br from-white/[0.07] to-white/[0.02] light:from-black/[0.04] light:to-transparent text-accent-ink shadow-[0_0_22px_rgba(103,199,232,0.15)] hover:scale-[1.05]'
              : 'border-transparent text-faint hover:scale-[1.05] hover:border-line-strong hover:bg-white/5 light:hover:bg-black/[0.04] hover:text-ink',
          )}
        >
          <Icon className="relative z-[1] h-[18px] w-[18px]" strokeWidth={1.6} />
          {active === key && (
            <span
              aria-hidden
              className="absolute start-[-0.75rem] top-1/2 h-2/5 w-[2.5px] -translate-y-1/2 rounded-full bg-accent shadow-[0_0_9px_rgba(103,199,232,0.8)]"
            />
          )}
          {dot && active !== key && (
            <span className="absolute end-2 top-2 h-[7px] w-[7px] rounded-full border-2 border-bg bg-accent shadow-[0_0_7px_rgba(103,199,232,0.9)]" />
          )}
        </button>
      ))}

      <div className="mt-auto flex flex-col items-center gap-2.5">
        <button
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? t('Passer en thème clair') : t('Passer en thème sombre')}
          title={theme === 'dark' ? t('Thème clair') : t('Thème sombre')}
          className={cn(
            'group relative grid h-[38px] w-[38px] place-items-center rounded-full border border-line text-muted',
            'transition-all duration-300 ease-[cubic-bezier(0.34,1.4,0.64,1)] hover:scale-[1.05] hover:border-line-strong hover:text-ink',
          )}
        >
          {theme === 'dark' ? <Sun className="h-4 w-4" strokeWidth={1.7} /> : <Moon className="h-4 w-4" strokeWidth={1.7} />}
        </button>
        <div className="grid h-[34px] w-[34px] place-items-center rounded-full border border-line-strong bg-gradient-to-br from-white/[0.11] to-white/[0.03] light:from-black/[0.06] light:to-transparent text-[11px] font-semibold text-ink-2">
          {user.initials}
        </div>
      </div>
    </aside>
  )
}

/** Bottom navigation for small screens — the side rail only exists from lg up. */
export function MobileNav({ active, onNavigate }: { active: PageKey; onNavigate: (key: PageKey) => void }) {
  const { t } = usePreferences()
  return (
    <nav
      aria-label={t('Navigation')}
      className="fixed inset-x-0 bottom-0 z-40 flex min-h-[var(--mobile-nav-height)] items-stretch justify-around border-t border-line bg-panel/95 px-2 pb-[max(8px,env(safe-area-inset-bottom))] pt-2 backdrop-blur-xl lg:hidden"
    >
      {ITEMS.map(({ key, label, icon: Icon }) => (
        <button
          key={key}
          aria-label={t(label)}
          title={t(label)}
          aria-current={active === key}
          onClick={() => onNavigate(key)}
          className={cn(
            'relative flex min-h-11 min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-xl px-0.5 py-1.5 transition-colors duration-200',
            active === key ? 'text-accent-ink' : 'text-faint',
          )}
        >
          <Icon className="h-[19px] w-[19px]" strokeWidth={active === key ? 2 : 1.6} />
          <span className={cn('max-w-full text-center text-[10.5px] leading-tight', active === key ? 'font-semibold' : 'font-medium')}>{t(label)}</span>
          {active === key && (
            <span aria-hidden className="absolute -top-2 h-[2.5px] w-8 rounded-full bg-accent shadow-[0_0_8px_rgba(103,199,232,0.8)]" />
          )}
        </button>
      ))}
    </nav>
  )
}
