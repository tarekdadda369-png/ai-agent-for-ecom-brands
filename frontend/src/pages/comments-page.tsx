import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { ArrowLeft, Image as ImageIcon, MessagesSquare, Send, Sparkles, TriangleAlert } from 'lucide-react'
import { usePreferences } from '@/lib/i18n'
import { cn, isRtl } from '@/lib/utils'
import { GlowButton } from '@/components/ui/glow-button'
import { PlatformIcon } from '@/components/brand-icons'
import { ApiErrorState } from '@/components/api-error'
import { fetchComments, replyToComment, type CommentStatus, type CommentView } from '@/lib/data'

const STATUS_LABEL: Record<CommentStatus, string> = {
  new: 'À répondre',
  ai_replied: 'Répondu par IA',
  human_replied: 'Répondu par humain',
  private: 'Passé en privé',
  ignored: 'Ignoré',
}

const STATUS_STYLE: Record<CommentStatus, string> = {
  new: 'border-amber-line bg-amber-soft text-amber',
  ai_replied: 'border-accent-line bg-accent-soft text-accent-ink',
  human_replied: 'border-line-strong bg-white/[0.06] text-ink',
  private: 'border-[rgba(232,168,84,0.3)] bg-[rgba(232,168,84,0.08)] text-amber-ink',
  ignored: 'border-line bg-white/[0.03] text-muted',
}

function initials(name: string) {
  return name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()
}

function Reply({
  r,
}: {
  r: { author: string; text: string; at: string; ai: boolean }
}) {
  const { t } = usePreferences()
  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 14, x: 20 }}
      animate={{ opacity: 1, y: 0, x: 0 }}
      transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
      className="flex max-w-[86%] flex-col items-end self-end sm:max-w-[72%]"
    >
      <div className="mb-[3px] mr-1 flex items-center gap-[6px] text-[11px] font-semibold text-muted">
        {r.author}
        <span
          className={cn(
            'inline-flex items-center gap-[3px] rounded-full border px-[6px] py-[1px] text-[10.5px] font-semibold',
            r.ai
              ? 'border-[rgba(103,199,232,0.22)] bg-accent-soft text-accent-ink'
              : 'border-line-strong bg-white/[0.05] light:bg-panel-2 text-ink-2',
          )}
        >
          {r.ai && <span className="h-[5px] w-[5px] rounded-full bg-accent" />}
          {r.ai ? t('IA') : t('Vous')} · {t('réponse publique')}
        </span>
      </div>
      <div
        dir="auto"
        lang={isRtl(r.text) ? 'ar' : undefined}
        className={cn(
          'rounded-2xl rounded-tr-[5px] border border-accent-line px-[13px] py-[9px] text-[14px] leading-[1.65]',
          r.ai
            ? 'bg-gradient-to-br from-[rgba(103,199,232,0.13)] to-[rgba(103,199,232,0.045)]'
            : 'bg-[rgba(103,199,232,0.07)]',
          isRtl(r.text) && 'text-right',
        )}
      >
        {r.text}
      </div>
      <div className="mt-[3px] font-mono text-[11px] tracking-[0.02em] text-muted">
        {r.at}
        <em className="ms-1 not-italic text-accent-ink/70">{r.ai ? `· ${t('envoyé par l’automatisation')}` : `· ${t('envoyé par vous')}`}</em>
      </div>
    </motion.div>
  )
}

export function CommentsPage({ onOpenConversation, currentUserName }: { onOpenConversation: (id: string) => void; currentUserName: string }) {
  const [comments, setComments] = useState<CommentView[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [announcement, setAnnouncement] = useState('')
  const [replyError, setReplyError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const { t, formatTime } = usePreferences()

  useEffect(() => {
    const controller = new AbortController()
    fetchComments(controller.signal)
      .then((list) => {
        setComments(list)
        // surface handoffs first — they are the only thing needing a human here
        const first = list.find((x) => x.platform === 'instagram' && x.status === 'new') ?? list.find((x) => x.platform === 'instagram')
        setSelectedId(first?.id ?? null)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [])

  const loading = comments === null && !failed
  // Instagram only — the Facebook tab was removed (no Facebook comments feed).
  const visible = (comments ?? []).filter((x) => x.platform === 'instagram')
  const selected = visible.find((x) => x.id === selectedId) ?? null
  const needsHuman = selected?.status === 'new'

  useEffect(() => {
    if (selectedId && !visible.some((comment) => comment.id === selectedId)) {
      const first = visible.find((comment) => comment.status === 'new') ?? visible[0]
      setSelectedId(first?.id ?? null)
    }
  }, [selectedId, visible])

  const sendReply = async () => {
    const text = draft.trim()
    if (!text || !selected || sending) return
    setSending(true)
    setReplyError(null)
    // Real send: the reply appears only when the API confirms it.
    const ok = await replyToComment(selected.connectionId, selected.id, text)
    setSending(false)
    if (!ok) {
      setReplyError(t('Échec de l’envoi — réessayez.'))
      return
    }
    setComments(
      (prev) =>
        (prev ?? []).map((x) =>
          x.id === selected.id
            ? {
                ...x,
                status: 'human_replied',
                replies: [...x.replies, { author: currentUserName, text, at: formatTime(new Date()), ai: false }],
              }
            : x,
        ),
    )
    setDraft('')
    setAnnouncement(t('Répondu par humain'))
  }

  if (failed) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <ApiErrorState onRetry={() => window.location.reload()} />
      </section>
    )
  }

  return (
    <section className="grid h-full min-h-0 min-w-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)] overflow-hidden lg:grid-cols-[360px_minmax(0,1fr)]">
      <span className="sr-only" aria-live="polite">{announcement}</span>
      <div className={`flex min-h-0 min-w-0 flex-col border-r border-line ${selected ? 'hidden lg:flex' : 'flex'}`}>
        <div className="px-4 pb-3.5 pt-5">
          <div className="flex items-baseline gap-2">
            <h1 className="text-[16px] font-semibold tracking-[-0.02em]">{t('Commentaires')}</h1>
            <span className="rounded-full border border-[rgba(103,199,232,0.18)] bg-accent-soft px-2 py-px font-mono text-[11px] text-accent-ink">
              {loading ? '·' : visible.length}
            </span>
          </div>
          <p className="mt-1.5 text-[12.5px] leading-[1.6] text-muted">
            {t("L'assistant répond automatiquement - seuls les cas qu'il ne gère pas attendent votre réponse.")}
          </p>
          <div className="mt-3.5">
            <span className="inline-flex items-center gap-2 rounded-[10px] border border-line bg-white/[0.03] px-3 py-2 text-[13px] font-semibold text-ink">
              <PlatformIcon platform="instagram" className="h-4 w-4 shrink-0" />
              Instagram
            </span>
          </div>
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto px-2 pb-2">
          {loading ? (
            <div className="space-y-1 p-2" aria-busy>
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="flex items-start gap-3 rounded-[14px] p-3">
                  <div className="skel h-[38px] w-[38px] shrink-0 rounded-full" />
                  <div className="flex-1">
                    <div className="skel mb-2 h-[11px] w-[38%]" />
                    <div className="skel h-[9px] w-[82%]" />
                  </div>
                </div>
              ))}
            </div>
          ) : visible.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-8 pb-8 text-center">
              <div className="mb-2 grid h-[52px] w-[52px] place-items-center rounded-full border border-line bg-white/[0.03]">
                <PlatformIcon platform="instagram" className="h-6 w-6 opacity-50" />
              </div>
              <b className="text-[14px] font-semibold">{t('Aucun commentaire')}</b>
              <p className="text-[13px] leading-[1.7] text-muted">
                {t('Les commentaires sur vos publications apparaîtront ici.')}
              </p>
            </div>
          ) : (
            visible.map((k) => (
              <button
                key={k.id}
                onClick={() => setSelectedId(k.id)}
                className={cn(
                  'flex w-full items-start gap-3 rounded-[14px] border p-3 text-start transition-colors duration-200',
                  k.id === selectedId
                    ? 'border-line-strong bg-gradient-to-br from-white/[0.065] to-white/[0.02]'
                    : 'border-transparent hover:bg-white/[0.03]',
                  k.status === 'new' && 'border-s-2 border-s-amber',
                )}
              >
                <span className="grid h-[38px] w-[38px] shrink-0 place-items-center rounded-full border border-line bg-gradient-to-br from-white/[0.09] to-white/[0.03] text-[12px] font-semibold text-ink-2">
                  {initials(k.contactName)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline gap-2">
                    <span className="text-[13.5px] font-semibold">{k.contactName}</span>
                    <span className="ms-auto shrink-0 font-mono text-[11px] tracking-[0.02em] text-muted">{formatTime(k.at)}</span>
                  </span>
                  <span dir="auto" className="mt-[2px] block truncate text-start text-[13px] text-muted">
                    {k.text}
                  </span>
                  <span className="mt-1.5 flex items-center gap-1.5 font-mono text-[11px] text-faint">
                    <ImageIcon className="h-3 w-3 shrink-0" />
                    {k.post.name}
                  </span>
                </span>
                <span className="flex shrink-0 flex-col items-end gap-1.5">
                  <span className={cn('rounded-full border px-2 py-[2px] text-[10.5px] font-semibold', STATUS_STYLE[k.status])}>
                    {t(STATUS_LABEL[k.status])}
                  </span>
                </span>
              </button>
            ))
          )}
        </div>
      </div>

      {/* detail */}
      {selected ? (
        <motion.div
          key={selected.id}
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: [0.22, 1, 0.36, 1] }}
          className="flex h-full min-h-0 min-w-0 flex-col bg-white/[0.006]"
        >
          <header className="flex flex-wrap items-center gap-3 border-b border-line bg-white/[0.012] px-4 py-3.5 light:bg-black/[0.02] sm:px-6">
            <button
              onClick={() => setSelectedId(null)}
              aria-label={t('Retour')}
              className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line text-muted lg:hidden"
            >
              <ArrowLeft className="direction-icon h-4 w-4" />
            </button>
            <span className="grid h-10 w-10 place-items-center rounded-full border border-line bg-gradient-to-br from-white/[0.09] to-white/[0.03] text-[12.5px] font-semibold text-ink-2">
              {initials(selected.contactName)}
            </span>
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold">{selected.contactName}</h2>
              <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12.5px] text-muted">
                <PlatformIcon platform={selected.platform} className="h-3 w-3" />
                {t('Commentaire sur « {post} »', { post: selected.post.name })}
                <span className="font-mono text-[11px]">· {t('{count} commentaires', { count: selected.post.commentCount })}</span>
              </p>
            </div>
            <div className="ms-auto flex w-full items-center justify-end gap-2 sm:w-auto">
              {selected.convertedConversationId && (
                <GlowButton
                  variant="accent"
                  icon={<MessagesSquare className="h-3.5 w-3.5" />}
                  onClick={() => onOpenConversation(selected.convertedConversationId!)}
                >
                  {t('Voir la conversation privée')}
                </GlowButton>
              )}
            </div>
          </header>

          <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-5 sm:px-6">
            <div className="mx-auto flex w-fit max-w-[90%] items-center gap-3 rounded-[14px] border border-line bg-white/[0.03] light:bg-panel px-3.5 py-2.5">
              <span className="grid h-10 w-10 place-items-center rounded-[10px] bg-gradient-to-br from-[#3a2f4d] to-[#1d2436]">
                <ImageIcon className="h-4 w-4 text-white/50" />
              </span>
              <span>
                <b className="block text-[12.5px] font-semibold">{t('Publication « {post} »', { post: selected.post.name })}</b>
                <span className="text-[12px] text-muted">{selected.post.at}</span>
              </span>
            </div>

            <motion.div
              layout
              initial={{ opacity: 0, y: 14, x: -20 }}
              animate={{ opacity: 1, y: 0, x: 0 }}
              transition={{ duration: 0.38, ease: [0.22, 1, 0.36, 1] }}
              className="flex max-w-[86%] flex-col items-start self-start sm:max-w-[72%]"
            >
              <div className="mb-[3px] ms-1 flex items-center gap-[6px] text-[11px] font-semibold text-muted">
                {selected.contactName}
                <span className="rounded-full border border-line bg-white/[0.05] light:bg-panel-2 px-[6px] py-[1px] text-[10.5px] font-semibold text-muted">
                  {t('Commentaire public')}
                </span>
              </div>
              <div
                dir="auto"
                lang={isRtl(selected.text) ? 'ar' : undefined}
                className={cn(
                  'rounded-2xl rounded-tl-[5px] border border-line bg-white/[0.05] light:bg-panel-2 px-[13px] py-[9px] text-[14px] leading-[1.65]',
                  isRtl(selected.text) && 'text-right',
                )}
              >
                {selected.text}
              </div>
              <div className="mt-[3px] font-mono text-[11px] tracking-[0.02em] text-muted">{formatTime(selected.at)}</div>
            </motion.div>

            {selected.replies.map((r, i) => (
              <Reply key={i} r={r} />
            ))}

            {needsHuman && (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
                className="mx-auto my-1 flex w-fit items-center gap-2.5 rounded-full border border-amber-line bg-amber-soft px-4 py-2 text-[12.5px] font-medium text-amber-ink"
              >
                <TriangleAlert className="h-3.5 w-3.5" />
                {t("L'assistant n'a pas su répondre à ce commentaire - à vous de jouer.")}
              </motion.div>
            )}
          </div>

          <div className="border-t border-line px-4 pb-4 pt-3 sm:px-6">
            {replyError && (
              <p role="alert" className="mb-2.5 rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[12.5px] leading-[1.6] text-amber-ink">
                {replyError}
              </p>
            )}
            {needsHuman ? (
              <div className="rounded-2xl border border-amber-line bg-[rgba(232,168,84,0.04)]">
                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={t('Répondre publiquement à {name}…', { name: selected.contactName })}
                  className="block min-h-[40px] w-full resize-none bg-transparent px-4 pb-1 pt-2.5 text-[14px] text-ink outline-none placeholder:text-faint"
                />
                <div className="flex flex-wrap items-center gap-2.5 py-2 pe-2 ps-4">
                  <span className="min-w-[200px] flex-1 text-[12px] text-muted">{t('Votre réponse part en commentaire public.')}</span>
                  <GlowButton variant="amber" className="ms-auto" icon={<Send className="h-3.5 w-3.5" />} onClick={() => void sendReply()}>
                    {sending ? t('Chargement…') : t('Répondre')}
                  </GlowButton>
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-center gap-2 py-3 text-[12.5px] text-muted">
                <Sparkles className="h-3.5 w-3.5 text-accent-ink" />
                {t("L'assistant répond automatiquement aux commentaires - rien à faire ici.")}
              </div>
            )}
          </div>
        </motion.div>
      ) : (
        <div className="hidden flex-1 flex-col items-center justify-center gap-2 px-10 text-center lg:flex">
          <b className="text-[15px] font-semibold">{t('Sélectionnez un commentaire')}</b>
          <p className="max-w-[340px] text-[13px] leading-[1.7] text-muted">
            {t("L'assistant répond seul - vous n'intervenez que sur les cas qu'il vous transmet.")}
          </p>
        </div>
      )}
    </section>
  )
}
