import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { ArrowLeft, Check, Pause, Send, Sparkles } from 'lucide-react'
import { usePreferences } from '@/lib/i18n'
import { cn, isRtl } from '@/lib/utils'
import { GlowButton } from '@/components/ui/glow-button'
import { ModeSwitch } from '@/components/mode-switch'
import { PlatformIcon } from '@/components/brand-icons'
import type { ConversationView, ConversationMode, MessageView } from '@/lib/data'

function TypingIndicator() {
  const { t } = usePreferences()
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.9 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.9 }}
      transition={{ duration: 0.2 }}
      className="inline-flex w-fit items-center gap-[5px] self-start rounded-2xl rounded-tl-[5px] border border-line bg-white/[0.05] light:bg-panel-2 px-[15px] py-3"
      aria-label={t("L'assistant écrit")}
    >
      {[0, 1, 2].map((i) => (
        <motion.span
          key={i}
          className="h-1.5 w-1.5 rounded-full bg-muted"
          animate={{ opacity: [0.35, 1, 0.35], y: [0, -3.5, 0] }}
          transition={{ duration: 0.9, repeat: Infinity, delay: i * 0.15, ease: 'easeInOut' }}
        />
      ))}
    </motion.div>
  )
}

function Message({ m, currentUserName, contactName, accountName }: { m: MessageView; currentUserName: string; contactName: string | null; accountName: string | null }) {
  const outbound = m.direction === 'outbound'
  const rtl = !!m.text && isRtl(m.text)
  const isAi = m.authorType === 'ai'
  const isSystem = m.authorType === 'system'
  const { t, formatTime } = usePreferences()

  if (isSystem) {
    return (
      <div className="mx-auto my-2 flex w-fit items-center gap-2 text-[12.5px] text-muted">
        <span className="grid h-5 w-5 place-items-center rounded-full border border-[rgba(103,199,232,0.25)] bg-accent-soft text-accent-ink">
          <Check className="h-2.5 w-2.5" strokeWidth={2.5} />
        </span>
        {m.text}
      </div>
    )
  }

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 14, scale: 0.96, x: outbound ? 20 : -20 }}
      animate={{ opacity: 1, y: 0, scale: 1, x: 0 }}
      transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
      className={cn('flex max-w-[68%] flex-col', outbound ? 'items-end self-end' : 'items-start self-start')}
    >
      <div className="mb-[3px] flex items-center gap-[6px] text-[11.5px] font-semibold text-muted" style={outbound ? { marginLeft: 0, marginRight: 3 } : { marginLeft: 3 }}>
        {outbound ? (
          <>
            {m.authorType === 'ai' ? m.authorName ?? accountName ?? t('IA') : currentUserName}
            {isAi && <AiTag label={t('IA')} />}
          </>
        ) : (
          m.authorName ?? contactName ?? t('Client')
        )}
      </div>
      <div
        dir="auto"
        lang={rtl ? 'ar' : undefined}
        className={cn(
          'rounded-2xl px-[13px] py-[9px] text-[14px] leading-[1.65]',
          outbound
            ? 'border border-accent-line bg-gradient-to-br from-[rgba(103,199,232,0.13)] to-[rgba(103,199,232,0.045)]'
            : 'border border-line bg-white/[0.05] light:bg-panel-2',
          outbound ? 'rounded-tr-[5px]' : 'rounded-tl-[5px]',
          rtl && 'text-right',
        )}
      >
        {m.text}
      </div>
      <div className="mt-[3px] font-mono text-[11px] tracking-[0.02em] text-muted">
        {formatTime(m.sentAt ?? m.createdAt)}
        {outbound && <em className="ms-1 not-italic text-accent-ink/70">· {isAi ? t('envoyé par l’automatisation') : t('envoyé par vous')}</em>}
      </div>
    </motion.div>
  )
}

function AiTag({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center gap-[3px] rounded-full border border-[rgba(103,199,232,0.22)] bg-accent-soft px-[7px] py-[1px] text-[10.5px] font-bold tracking-[0.03em] text-accent-ink">
      <span className="h-[5px] w-[5px] rounded-full bg-accent" />
      {label}
    </span>
  )
}

// Memoized: search typing and list interactions don't re-render the open thread.
export const Thread = memo(function Thread({
  conversation,
  messages,
  loading,
  mode,
  onModeChange,
  onBack,
  currentUserName,
  onSend,
}: {
  conversation: ConversationView
  messages: MessageView[]
  loading: boolean
  mode: ConversationMode
  onModeChange: (mode: ConversationMode) => void
  onBack: () => void
  currentUserName: string
  onSend: (text: string) => Promise<{ ok: boolean; error?: string }>
}) {
  const [visibleCount, setVisibleCount] = useState(0)
  const [isTyping, setIsTyping] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const playToken = useRef(0)
  const reduceMotion = useReducedMotion()
  const { t, formatDate } = usePreferences()


  const scrollToBottom = useCallback(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' })
  }, [reduceMotion])

  useEffect(() => {
    setIsTyping(false)
    setSendError(null)
    setVisibleCount(messages.length)
    ++playToken.current
  }, [messages])

  // Real send: the message appears only when the API confirms it (the
  // parent appends the confirmed message to `messages`). On failure the
  // draft stays and a clear error is shown — nothing is faked.
  const send = async () => {
    const text = draft.trim()
    if (!text || sending) return
    setSending(true)
    setSendError(null)
    const result = await onSend(text)
    setSending(false)
    if (result.ok) {
      setDraft('')
      requestAnimationFrame(scrollToBottom)
    } else {
      setSendError(t('Échec de l’envoi. Réessayez ou vérifiez la fenêtre de message de 24 h.'))
    }
  }

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-col bg-white/[0.006]">
      <header className="flex items-center gap-3 border-b border-line bg-white/[0.012] light:bg-black/[0.02] px-5 py-3.5">
        <button onClick={onBack} className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line text-muted lg:hidden" aria-label={t('Retour')}>
          <ArrowLeft className="direction-icon h-4 w-4" />
        </button>
        <span className="relative grid h-[52px] w-[52px] shrink-0 place-items-center" dir="ltr">
          <span className="absolute inset-0 grid place-items-center rounded-[16px] border border-line-strong bg-gradient-to-br from-white/[0.11] to-white/[0.025] text-[12.5px] font-semibold text-ink-2 shadow-[0_8px_24px_rgba(0,0,0,0.25)] light:from-black/[0.05] light:to-transparent">
            {conversation.contactName?.slice(0, 2).toUpperCase() ?? '?'}
          </span>
          <span className="absolute -bottom-0.5 -end-0.5 z-[1] grid h-7 w-7 place-items-center rounded-[9px] border border-accent-line bg-panel shadow-[0_4px_12px_rgba(0,0,0,0.42),0_0_14px_rgba(103,199,232,0.14)]">
            <PlatformIcon platform={conversation.platform} className="h-[18px] w-[18px]" />
          </span>
        </span>
        <div className="min-w-0">
          <h1 className="text-[15px] font-semibold tracking-[-0.015em]">{conversation.contactName ?? t('Inconnu')}</h1>
          <p className="mt-[2px] flex items-center gap-1.5 truncate text-[11.5px] text-muted">
            <span className="capitalize">{conversation.platform}</span>
            {conversation.accountName && <span>· {conversation.accountName}</span>}
            {conversation.kind === 'comment_thread' && <span className="font-medium text-accent-ink">· {t('Commentaire public')}</span>}
          </p>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-3 px-5 pt-3.5">
        <ModeSwitch mode={mode} onChange={onModeChange} />
        <span
          className={cn(
            'inline-flex items-center gap-2 rounded-[10px] border px-3 py-[6px] text-[12.5px] transition-colors duration-300',
            mode === 'human' && 'border-amber-line bg-amber-soft text-amber-ink',
            mode === 'ai' && 'border-accent-line bg-accent-soft text-accent-ink',
            mode === 'paused' && 'border-line bg-white/[0.03] text-muted',
          )}
        >
          {mode === 'human' && <Check className="h-3 w-3" strokeWidth={2.5} />}
          {mode === 'ai' && <Sparkles className="h-3 w-3" strokeWidth={2} />}
          {mode === 'paused' && <Pause className="h-3 w-3" strokeWidth={2.2} />}
          {mode === 'human'
            ? t('Vous avez la main - l’assistant est en retrait.')
            : mode === 'ai'
              ? t('L’assistant répond automatiquement.')
              : t('Personne ne répond tant que la conversation est en pause.')}
        </span>
      </div>

      <div ref={scrollRef} role="log" aria-live="polite" className="flex min-h-0 flex-1 flex-col gap-[3px] overflow-y-auto px-5 pb-2.5 pt-4">
        <div className="mx-auto mb-2 mt-1 flex items-center gap-3 text-[11.5px] font-semibold uppercase tracking-[0.09em] text-muted before:h-px before:w-12 before:bg-line after:h-px after:w-12 after:bg-line">
          {messages[0] ? formatDate(messages[0].sentAt ?? messages[0].createdAt, { weekday: 'long', day: 'numeric', month: 'long' }) : ''}
        </div>
        {loading ? (
          <div className="mt-auto flex flex-col gap-3 pb-6" aria-busy>
            <p className="text-[12.5px] text-muted">{t('Synchronisation des derniers messages…')}</p>
            <div className="skel h-[38px] w-2/5 rounded-2xl" />
            <div className="skel ms-auto h-[56px] w-1/2 rounded-2xl" />
            <div className="skel h-[38px] w-1/3 rounded-2xl" />
          </div>
        ) : (
          <>
            {messages.slice(0, visibleCount).map((m) => (
              <Message key={m.id} m={m} currentUserName={currentUserName} contactName={conversation.contactName} accountName={conversation.accountName} />
            ))}
            <AnimatePresence>{isTyping && <TypingIndicator />}</AnimatePresence>
          </>
        )}
      </div>

      <div className="border-t border-line px-5 pb-3.5 pt-3">
        {sendError && (
          <p role="alert" className="mb-2.5 rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-amber-ink">
            {sendError}
          </p>
        )}
        <div
          className={cn(
            'rounded-2xl border border-line-strong bg-white/[0.03] light:bg-white/70 backdrop-blur',
          )}
        >
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
            placeholder={t('Écrire en tant que {name}…', { name: currentUserName })}
            className="block min-h-[44px] w-full resize-none bg-transparent px-4 pb-1 pt-3 text-[14px] text-ink outline-none placeholder:text-faint"
          />
          <div className="flex flex-wrap items-center gap-2.5 py-2 pe-2 ps-4">
            <span className="min-w-[220px] flex-1 text-[12px] text-muted">
              {mode === 'ai' ? (
                <>{t("L'envoi passera la conversation en mode")} <b className="font-semibold text-amber">{t('Humain')}</b>.</>
              ) : mode === 'human' ? (
                <>{t("L'envoi garde la conversation en mode")} <b className="font-semibold text-amber">{t('Humain')}</b>.</>
              ) : (
                <>{t('La conversation est en')} <b className="font-semibold text-ink-2">{t('Pause')}</b> - {t('reprenez-la pour répondre.')}</>
              )}
            </span>
            <GlowButton variant="accent" className="ms-auto" icon={<Send className="h-3.5 w-3.5" />} onClick={() => void send()} ariaLabel={t('Envoyer')}>
              {sending ? t('Chargement…') : t('Envoyer')}
            </GlowButton>
          </div>
        </div>
      </div>
    </main>
  )
})
