import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  FileSpreadsheet, FileUp, ScanLine, Check,
  Clock3, RefreshCw, TriangleAlert, ArrowUp,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { ApiErrorState } from '@/components/api-error'
import { fetchSources, type SourceState, type SourceType, type SourceView } from '@/lib/data'

/**
 * Sources de données — the page where the client gives the automation access
 * to business information. Deliberately NOT an integration UI: no schemas,
 * no mapping, no databases. Plain states + what we need from the client.
 *
 * Reduced scope: Google Sheets, Excel/CSV files, and Documents only.
 * Local-bridge, cloud API/ERP and delivery cards were removed.
 */

const STATE_LABEL: Record<SourceState, string> = {
  connected: 'Connecté',
  ready: 'Prêt',
  processing: 'Traitement',
  syncing: 'Synchronisation',
  needs_setup: 'À configurer',
  attention: 'Attention',
  offline: 'Hors ligne',
  error: 'Erreur',
}

const STATE_STYLE: Record<SourceState, string> = {
  connected: 'border-line-strong bg-white/[0.06] text-ink-2',
  ready: 'border-accent-line bg-accent-soft text-accent-ink',
  processing: 'border-accent-line bg-accent-soft text-accent-ink',
  syncing: 'border-accent-line bg-accent-soft text-accent-ink',
  needs_setup: 'border-amber-line bg-amber-soft text-amber',
  attention: 'border-amber-line bg-amber-soft text-amber',
  offline: 'border-line-strong bg-white/[0.06] text-muted',
  error: 'border-[rgba(224,90,90,0.35)] bg-[rgba(224,90,90,0.08)] text-[#E08A8A]',
}

type KeptType = Extract<SourceType, 'google_sheets' | 'file' | 'documents'>

const TYPE_META: Record<KeptType, { title: string; desc: string; icon: typeof FileSpreadsheet }> = {
  google_sheets: {
    title: 'Google Sheets',
    desc: 'Vos données tenues dans un tableur en ligne — connexion directe.',
    icon: FileSpreadsheet,
  },
  file: {
    title: 'Excel / CSV',
    desc: 'Envoyez un fichier existant — nous le préparons pour l’automatisation.',
    icon: FileUp,
  },
  documents: {
    title: 'Documents / Papier',
    desc: 'Photos, scans, PDF, listes papier — envoyez-les, nous les rendons utilisables.',
    icon: ScanLine,
  },
}

function StateChip({ state }: { state: SourceState }) {
  const { t } = usePreferences()
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-[3px] text-[11px] font-semibold', STATE_STYLE[state])}>
      {(state === 'syncing' || state === 'processing') && <RefreshCw className="h-3 w-3 animate-spin [animation-duration:2.4s]" />}
      {(state === 'ready' || state === 'connected') && <Check className="h-3 w-3" strokeWidth={2.5} />}
      {(state === 'attention' || state === 'needs_setup') && <TriangleAlert className="h-3 w-3" />}
      {(state === 'offline' || state === 'error') && <span className="h-[5px] w-[5px] rounded-full bg-[#E08A8A]" />}
      {t(STATE_LABEL[state])}
    </span>
  )
}

function SourceCard({ source }: { source: SourceView & { type: KeptType } }) {
  const meta = TYPE_META[source.type]
  const Icon = meta.icon
  const fileInput = useRef<HTMLInputElement>(null)
  const [selectedFile, setSelectedFile] = useState<string | null>(source.fileName ?? null)
  const needsClient = !!source.actionNeeded
  const { t, formatDate, formatTime, formatNumber } = usePreferences()
  const localizedSync = source.lastSync
    ? t('Dernière synchro {date}', { date: `${formatDate(source.lastSync, { day: 'numeric', month: 'long' })} · ${formatTime(source.lastSync)}` })
    : null
  const localizedRecords = source.recordsSynced == null
    ? null
    : t('{count} enregistrements synchronisés', { count: formatNumber(source.recordsSynced) })

  return (
    <motion.article className="card flex h-full min-h-[360px] flex-col md:h-[460px] md:min-h-0" style={{ padding: 18 }}>
      <div className="flex items-start gap-3">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[13px] border border-line bg-white/[0.04] light:bg-black/[0.04]">
          <Icon className="h-5 w-5 text-accent-ink" strokeWidth={1.6} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[14.5px] font-semibold leading-snug">{source.name}</h2>
          <p className="text-[12px] text-muted">{t(meta.title)}</p>
        </div>
        {source.comingSoon ? (
          <span className="inline-flex shrink-0 items-center rounded-full border border-line bg-white/[0.04] light:bg-black/[0.04] px-2.5 py-[3px] text-[11px] font-semibold text-muted">
            {t('Sur étude')}
          </span>
        ) : (
          <StateChip state={source.state} />
        )}
      </div>

      <p className="mt-3 text-[13px] leading-[1.65] text-muted">{source.detail ?? t(meta.desc)}</p>

      {/* high-level facts — never technical internals */}
      {(source.lastSync || source.recordsSynced != null) && (
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 border-t border-line pt-3 font-mono text-[11px] text-muted">
          {localizedSync && <span>{localizedSync}</span>}
          {localizedRecords && <span>{localizedRecords}</span>}
        </div>
      )}

      {/* what we need from the client — its own calm slot, never blocks the card identity */}
      {needsClient && (
        <div className="mt-3 flex items-start gap-2 rounded-xl border border-amber-line bg-amber-soft px-3 py-2.5 text-[12.5px] leading-[1.6] text-amber-ink">
          <Clock3 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {source.actionNeeded}
        </div>
      )}

      {selectedFile && (
        <div className="mt-3 flex items-start gap-2 rounded-xl border border-line bg-white/[0.02] px-3 py-2.5 text-[12.5px] leading-[1.6] text-ink-2">
          <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-ink" />
          <span className="min-w-0 truncate">« {selectedFile} »</span>
        </div>
      )}

      <div className="mt-auto flex items-center gap-2 pt-3">
        {(source.type === 'file' || source.type === 'documents') && (
          <>
            <input
              ref={fileInput}
              type="file"
              className="hidden"
              accept={source.type === 'documents' ? 'image/*,application/pdf' : '.xlsx,.xls,.csv'}
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) setSelectedFile(f.name)
                e.target.value = ''
              }}
            />
            <button
              onClick={() => fileInput.current?.click()}
              className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-accent-line bg-gradient-to-br from-accent-soft to-transparent px-3.5 py-2 text-[12.5px] font-semibold text-accent-ink shadow-[0_0_16px_rgba(103,199,232,0.12)] transition-all duration-200 hover:shadow-[0_0_26px_rgba(103,199,232,0.24)] active:scale-[0.96]"
            >
              <ArrowUp className="h-3.5 w-3.5" />
              {t(selectedFile ? 'Envoyer un nouveau fichier' : 'Envoyer un fichier')}
            </button>
          </>
        )}
        {source.type === 'google_sheets' && (
          <span className="inline-flex items-center gap-2 font-mono text-[11px] text-faint">
            <Clock3 className="h-3 w-3" />
            {t('Notre équipe s’occupe de la connexion.')}
          </span>
        )}
      </div>
    </motion.article>
  )
}

const SECTION_ORDER: KeptType[] = ['google_sheets', 'file', 'documents']

export function SourcesPage() {
  const [sources, setSources] = useState<SourceView[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [nonce, setNonce] = useState(0)
  const { t } = usePreferences()

  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    fetchSources(controller.signal)
      .then(setSources)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [nonce])

  if (failed) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <ApiErrorState onRetry={() => setNonce((n) => n + 1)} />
      </section>
    )
  }

  const kept = (sources ?? []).filter((x): x is SourceView & { type: KeptType } =>
    x.type === 'google_sheets' || x.type === 'file' || x.type === 'documents',
  )

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
      <div className="border-b border-line px-4 pb-6 pt-6 sm:px-6 2xl:px-0">
        <div className="mx-auto max-w-[1080px]">
          <h1 className="text-[17px] font-semibold tracking-[-0.02em]">{t('Sources de données')}</h1>
          <p className="mt-1.5 max-w-[640px] text-[13px] leading-[1.7] text-muted">
            {t("Donnez à l'automatisation accès aux informations de votre activité - tableurs, fichiers, logiciels, documents. La connexion technique et la mise en forme restent notre responsabilité.")}
          </p>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1080px] px-4 py-7 sm:px-6 2xl:px-0">
        {sources === null ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3" aria-busy>
            {[0, 1, 2].map((i) => (
              <div key={i} className="card flex flex-col gap-3">
                <div className="flex items-center gap-3">
                  <div className="skel h-11 w-11 rounded-[13px]" />
                  <div className="flex-1"><div className="skel mb-2 h-[11px] w-1/2" /><div className="skel h-[9px] w-1/3" /></div>
                </div>
                <div className="skel h-[9px] w-[85%]" />
                <div className="skel h-[9px] w-[60%]" />
              </div>
            ))}
          </div>
        ) : kept.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-8 py-16 text-center">
            <b className="text-[14px] font-semibold">{t('Aucun résultat')}</b>
            <p className="max-w-[360px] text-[13px] leading-[1.7] text-muted">
              {t("Donnez à l'automatisation accès aux informations de votre activité - tableurs, fichiers, logiciels, documents. La connexion technique et la mise en forme restent notre responsabilité.")}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 items-stretch gap-5 md:grid-cols-2 xl:grid-cols-3">
            {SECTION_ORDER.map((type) => {
              const items = kept.filter((x) => x.type === type)
              const meta = TYPE_META[type]
              return (
                <div key={type} className="h-full">
                  {items.length === 0 && (
                    <SourceCard
                      source={{ id: type, type, name: meta.title, state: 'needs_setup', detail: null, lastSync: null, recordsSynced: null, actionNeeded: null }}
                    />
                  )}
                  {items.map((x) => <SourceCard key={x.id} source={x} />)}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
