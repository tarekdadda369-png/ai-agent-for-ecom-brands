import { useState } from 'react'
import { motion } from 'framer-motion'
import { Lock } from 'lucide-react'
import { usePreferences } from '@/lib/i18n'
import { GlowButton } from '@/components/ui/glow-button'
import { BrandLogo } from '@/components/brand-logo'
import { ApiError, login } from '@/lib/data'

export function LoginPage({ onSuccess }: { onSuccess: () => void }) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const { t } = usePreferences()

  const submit = async () => {
    if (!password.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      await login(password)
      onSuccess()
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? t('Mot de passe incorrect — réessayez.') : t('Échec de la connexion — réessayez.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-full flex-col items-center justify-center px-4 py-10">
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
        className="card w-full max-w-[400px]"
        style={{ padding: 24 }}
      >
        <div className="flex flex-col items-center text-center">
          <BrandLogo className="h-[44px] w-[44px] drop-shadow-[0_0_14px_rgba(103,199,232,0.25)]" />
          <h1 className="mt-4 text-[17px] font-semibold tracking-[-0.02em]">{t('Bienvenue')}</h1>
          <p className="mt-1.5 text-[13px] leading-[1.7] text-muted">
            {t('Entrez votre mot de passe pour accéder à votre espace.')}
          </p>
        </div>

        <label className="mt-5 block">
          <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Mot de passe')}</span>
          <div className="flex min-h-12 items-center gap-2.5 rounded-xl border border-line bg-white/[0.03] px-3.5 py-2 text-muted transition-[border-color,box-shadow] focus-within:border-accent-line focus-within:shadow-[0_0_0_3px_rgba(103,199,232,0.07)] light:bg-white/70">
            <Lock aria-hidden className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void submit()
                }
              }}
              placeholder={t('Mot de passe')}
              aria-label={t('Mot de passe')}
              className="w-full bg-transparent text-[14px] text-ink outline-none placeholder:text-faint"
            />
          </div>
        </label>

        {error && (
          <p role="alert" className="mt-3 rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[13px] leading-[1.6] text-amber-ink">
            {error}
          </p>
        )}

        <GlowButton
          variant="accent"
          onClick={() => void submit()}
          className="mt-4 w-full justify-center !min-h-12 !text-[14px]"
        >
          {busy ? t('Connexion…') : t('Se connecter')}
        </GlowButton>
      </motion.div>
    </div>
  )
}
