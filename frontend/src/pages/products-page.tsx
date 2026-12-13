import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, Plus, Trash2, Upload } from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePreferences } from '@/lib/i18n'
import { GlowButton } from '@/components/ui/glow-button'
import { ApiErrorState, DemoBadge } from '@/components/api-error'
import {
  fetchProducts,
  fetchCountries,
  fetchStoreInfo,
  saveProducts,
  saveStoreInfo,
  type ProductView,
  type CountryOption,
  type StoreInfo,
} from '@/lib/data'

function csvEscape(value: string | number | null) {
  const s = value == null ? '' : String(value)
  return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s
}

// The API may return stock as a per-size object (seeded products) or a plain
// number (total stock, what this table edits). Normalize to a single number
// for the table — the sum of per-size stock — so the input never shows
// "[object Object]". Saving a number back is fine: the backend stores it.
function normalizeStock(stock: unknown): number | null {
  if (typeof stock === 'number' && Number.isFinite(stock)) return stock
  if (stock && typeof stock === 'object') {
    const total = Object.values(stock as Record<string, unknown>).reduce<number>(
      (sum, v) => sum + (typeof v === 'number' ? v : 0),
      0,
    )
    return total
  }
  return null
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else inQuotes = false
      } else field += ch
    } else if (ch === '"') inQuotes = true
    else if (ch === ',') { row.push(field); field = '' }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
    } else field += ch
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row) }
  return rows
}

function ProductCard({
  product,
  onChange,
  onDelete,
}: {
  product: ProductView
  onChange: (patch: Partial<ProductView>) => void
  onDelete: () => void
}) {
  const { t } = usePreferences()
  const inputCls =
    'min-h-11 w-full rounded-xl border border-line bg-white/[0.03] px-3.5 py-2.5 text-[13px] text-ink outline-none transition-[border-color,box-shadow] focus:border-accent-line focus:shadow-[0_0_0_3px_rgba(103,199,232,0.07)] light:bg-white/70'
  return (
    <div className="card">
      <div className="flex items-start justify-between gap-3">
        <label className="min-w-0 flex-1">
          <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Nom')}</span>
          <input aria-label={t('Nom')} value={product.name} onChange={(e) => onChange({ name: e.target.value })} className={inputCls} />
        </label>
        <button
          onClick={onDelete}
          aria-label={t('Supprimer')}
          className="mt-6 grid h-11 w-11 shrink-0 place-items-center rounded-xl border border-line text-muted transition-colors hover:border-[rgba(224,90,90,0.4)] hover:text-[#E08A8A]"
        >
          <Trash2 className="h-4 w-4" strokeWidth={1.7} />
        </button>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Prix')}</span>
          <input
            aria-label={t('Prix')}
            type="number"
            inputMode="decimal"
            min={0}
            value={Number.isFinite(product.price) ? product.price : ''}
            onChange={(e) => onChange({ price: Number(e.target.value) || 0 })}
            className={inputCls}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Devise')}</span>
          <input aria-label={t('Devise')} value={product.currency} onChange={(e) => onChange({ currency: e.target.value })} className={inputCls} />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Tailles')}</span>
          <input
            aria-label={t('Tailles')}
            value={product.sizes.join(', ')}
            placeholder={t('Tailles séparées par des virgules')}
            onChange={(e) => onChange({ sizes: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })}
            className={inputCls}
          />
        </label>
        <label className="block">
          <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Stock')}</span>
          <input
            aria-label={t('Stock')}
            type="number"
            inputMode="numeric"
            min={0}
            value={product.stock ?? ''}
            placeholder="—"
            onChange={(e) => onChange({ stock: e.target.value === '' ? null : Math.max(0, Number(e.target.value) || 0) })}
            className={inputCls}
          />
        </label>
      </div>
    </div>
  )
}

export function ProductsPage() {
  const [products, setProducts] = useState<ProductView[] | null>(null)
  const [storeInfo, setStoreInfo] = useState<StoreInfo | null>(null)
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [savedAt, setSavedAt] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [infoSaving, setInfoSaving] = useState(false)
  const [infoSavedAt, setInfoSavedAt] = useState<string | null>(null)
  const [infoError, setInfoError] = useState<string | null>(null)
  const [countries, setCountries] = useState<CountryOption[]>([])
  const fileInput = useRef<HTMLInputElement>(null)
  const { t, locale } = usePreferences()

  const load = useCallback(() => {
    setFailed(false)
    const controller = new AbortController()
    Promise.all([fetchProducts(controller.signal), fetchStoreInfo(controller.signal)])
      .then(([p, info]) => {
        setProducts(p.map((prod) => ({ ...prod, stock: normalizeStock(prod.stock) })))
        setStoreInfo(info)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    fetchCountries(controller.signal).then(setCountries).catch(() => { /* optional list */ })
    return () => controller.abort()
  }, [])

  useEffect(() => load(), [load])

  /** Picking a country also sets its currency (still editable). */
  const pickCountry = (code: string) => {
    if (!storeInfo) return
    const c = countries.find((x) => x.code === code)
    // Saudi-only methods (Mada, Apple Pay…) make no sense elsewhere: reset to cash on delivery.
    const saudiOnly = /mada|apple pay|stc pay/i.test(storeInfo.payment ?? '')
    setStoreInfo({
      ...storeInfo,
      country: code,
      currency: c?.currency ?? storeInfo.currency,
      payment: code !== 'SA' && saudiOnly ? 'الدفع عند الاستلام (COD)' : storeInfo.payment,
    })
  }

  const patchProduct = (id: string, patch: Partial<ProductView>) =>
    setProducts((prev) => (prev ?? []).map((p) => (p.id === id ? { ...p, ...patch } : p)))

  const addProduct = () =>
    setProducts((prev) => [
      ...(prev ?? []),
      { id: `new-${Date.now()}`, name: '', price: 0, currency: storeInfo?.currency || prev?.[0]?.currency || 'SAR', sizes: [], stock: null },
    ])

  const saveAll = async () => {
    if (saving || products === null) return
    setSaving(true)
    setSaveError(null)
    const ok = await saveProducts(products)
    if (ok) setSavedAt(new Date().toISOString())
    else setSaveError(t('La modification n’a pas pu être enregistrée — réessayez.'))
    setSaving(false)
  }

  const saveInfo = async () => {
    if (infoSaving || storeInfo === null) return
    setInfoSaving(true)
    setInfoError(null)
    const ok = await saveStoreInfo(storeInfo)
    if (ok) setInfoSavedAt(new Date().toISOString())
    else setInfoError(t('La modification n’a pas pu être enregistrée — réessayez.'))
    setInfoSaving(false)
  }

  const exportCsv = () => {
    if (!products) return
    const header = ['name', 'price', 'currency', 'sizes', 'stock']
    const lines = [
      header.join(','),
      ...products.map((p) =>
        [csvEscape(p.name), csvEscape(p.price), csvEscape(p.currency), csvEscape(p.sizes.join(';')), csvEscape(p.stock)].join(','),
      ),
    ]
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = 'products.csv'
    a.click()
    URL.revokeObjectURL(url)
  }

  const importCsv = async (file: File) => {
    const text = await file.text()
    const rows = parseCsv(text).filter((r) => r.some((cell) => cell.trim() !== ''))
    if (rows.length === 0) return
    const header = rows[0].map((h) => h.trim().toLowerCase())
    const hasHeader = header.includes('name') || header.includes('nom')
    const dataRows = hasHeader ? rows.slice(1) : rows
    const idx = (name: string) => header.indexOf(name)
    const imported: ProductView[] = dataRows.map((r, i) => ({
      id: `import-${Date.now()}-${i}`,
      name: r[idx('name') >= 0 ? idx('name') : 0] ?? '',
      price: Number(r[idx('price') >= 0 ? idx('price') : 1] ?? 0) || 0,
      currency: (r[idx('currency') >= 0 ? idx('currency') : 2] ?? 'SAR') || 'SAR',
      sizes: (r[idx('sizes') >= 0 ? idx('sizes') : 3] ?? '').split(/[;,]/).map((s) => s.trim()).filter(Boolean),
      stock: r[idx('stock') >= 0 ? idx('stock') : 4] ? Number(r[idx('stock')]) || null : null,
    }))
    const next = [...(products ?? []), ...imported]
    setProducts(next)
    const ok = await saveProducts(next)
    if (!ok) setSaveError(t('La modification n’a pas pu être enregistrée — réessayez.'))
    else setSavedAt(new Date().toISOString())
  }

  if (failed) {
    return (
      <section className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
        <ApiErrorState onRetry={load} />
      </section>
    )
  }

  const loading = products === null || storeInfo === null
  const infoFields: { key: Exclude<keyof StoreInfo, 'country' | 'currency' | 'name'>; label: string; multiline?: boolean }[] = [
    { key: 'delivery', label: t('Livraison'), multiline: true },
    { key: 'returns', label: t('Retours'), multiline: true },
    { key: 'payment', label: t('Paiement'), multiline: true },
    { key: 'hours', label: t('Horaires') },
    { key: 'about', label: t('À propos'), multiline: true },
  ]
  const inputCls =
    'min-h-11 w-full rounded-xl border border-line bg-white/[0.03] px-3.5 py-2.5 text-[13px] text-ink outline-none transition-[border-color,box-shadow] focus:border-accent-line focus:shadow-[0_0_0_3px_rgba(103,199,232,0.07)] light:bg-white/70'

  return (
    <section className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-[var(--mobile-nav-height)] lg:pb-0">
      <div className="border-b border-line px-4 pb-6 pt-6 sm:px-6 2xl:px-0">
        <div className="mx-auto flex max-w-[1080px] flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-[17px] font-semibold tracking-[-0.02em]">{t('Produits')}</h1>
            <p className="mt-1.5 text-[13px] leading-[1.7] text-muted">
              {t('Les prix et les informations que l’assistant utilise pour répondre aux clients.')}
            </p>
          </div>
          <DemoBadge />
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1080px] space-y-4 px-4 py-6 sm:px-6 2xl:px-0">
        <div className="flex flex-wrap items-center gap-2">
          <GlowButton variant="accent" icon={<Plus className="h-3.5 w-3.5" />} onClick={addProduct}>
            {t('Ajouter un produit')}
          </GlowButton>
          <GlowButton variant="ghost" icon={<Download className="h-3.5 w-3.5" />} onClick={exportCsv}>
            {t('Exporter CSV')}
          </GlowButton>
          <input
            ref={fileInput}
            type="file"
            accept=".csv,text/csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void importCsv(f)
              e.target.value = ''
            }}
          />
          <GlowButton variant="ghost" icon={<Upload className="h-3.5 w-3.5" />} onClick={() => fileInput.current?.click()}>
            {t('Importer CSV')}
          </GlowButton>
          <GlowButton variant="accent" className="ms-auto" onClick={() => void saveAll()}>
            {saving ? t('Chargement…') : savedAt ? t('Enregistré') : t('Enregistrer')}
          </GlowButton>
        </div>
        {saveError && (
          <p role="alert" className="rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[13px] leading-[1.6] text-amber-ink">
            {saveError}
          </p>
        )}

        {loading ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2" aria-busy>
            {[0, 1].map((i) => (
              <div key={i} className="card"><div className="skel mb-3 h-[11px] w-1/2" /><div className="skel h-[44px] w-full" /></div>
            ))}
          </div>
        ) : products.length === 0 ? (
          <div className="card flex flex-col items-center justify-center gap-2 px-8 py-12 text-center">
            <b className="text-[14px] font-semibold">{t('Aucun produit pour le moment.')}</b>
            <p className="text-[13px] leading-[1.7] text-muted">{t('Les prix et les informations que l’assistant utilise pour répondre aux clients.')}</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {products.map((p) => (
              <ProductCard
                key={p.id}
                product={p}
                onChange={(patch) => patchProduct(p.id, patch)}
                onDelete={() => setProducts((prev) => (prev ?? []).filter((x) => x.id !== p.id))}
              />
            ))}
          </div>
        )}

        {/* Store info — plain-words fields the assistant uses to answer. */}
        <div className="card" style={{ padding: 18 }}>
          <h2 className="text-[12.5px] font-semibold text-muted">{t('Informations de la boutique')}</h2>
          {loading || !storeInfo ? (
            <div className="mt-4 space-y-3" aria-busy>
              {[0, 1, 2].map((i) => <div key={i} className="skel h-[44px] w-full" />)}
            </div>
          ) : (
            <div className="mt-3 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <label className="block sm:col-span-2">
                <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Nom de la boutique')}</span>
                <input
                  value={storeInfo.name}
                  placeholder={t('Le nom que l’agent utilise pour se présenter')}
                  onChange={(e) => setStoreInfo({ ...storeInfo, name: e.target.value })}
                  className={inputCls}
                />
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Pays')}</span>
                <select value={storeInfo.country} onChange={(e) => pickCountry(e.target.value)} className={cn(inputCls, 'cursor-pointer')}>
                  <option value="">{t('Choisir un pays')}</option>
                  {countries.map((c) => (
                    <option key={c.code} value={c.code} className="bg-panel text-ink">
                      {locale === 'ar' ? c.name_ar : c.name_en} ({c.dial.startsWith('+') ? c.dial : `+${c.dial}`})
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-[11.5px] leading-[1.5] text-muted">{t('Sert à valider les numéros de téléphone et à proposer les villes.')}</span>
              </label>
              <label className="block">
                <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{t('Devise')}</span>
                <input
                  value={storeInfo.currency}
                  maxLength={3}
                  placeholder="SAR"
                  onChange={(e) => setStoreInfo({ ...storeInfo, currency: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })}
                  className={cn(inputCls, 'font-mono uppercase')}
                />
              </label>
              {infoFields.map(({ key, label, multiline }) => (
                <label key={key} className={cn('block', multiline && key !== 'hours' && 'sm:col-span-2')}>
                  <span className="mb-1.5 block text-[12.5px] font-medium text-muted">{label}</span>
                  {multiline ? (
                    <textarea
                      value={storeInfo[key]}
                      rows={2}
                      onChange={(e) => setStoreInfo({ ...storeInfo, [key]: e.target.value })}
                      className={cn(inputCls, 'min-h-[68px] resize-y py-2.5 leading-[1.6]')}
                    />
                  ) : (
                    <input
                      value={storeInfo[key]}
                      onChange={(e) => setStoreInfo({ ...storeInfo, [key]: e.target.value })}
                      className={inputCls}
                    />
                  )}
                </label>
              ))}
            </div>
          )}
          {infoError && (
            <p role="alert" className="mt-3 rounded-xl border border-amber-line bg-amber-soft px-3.5 py-2.5 text-[13px] leading-[1.6] text-amber-ink">
              {infoError}
            </p>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <GlowButton variant="accent" onClick={() => void saveInfo()}>
              {infoSaving ? t('Chargement…') : infoSavedAt ? t('Enregistré') : t('Enregistrer')}
            </GlowButton>
            {infoSavedAt && <span className="text-[12.5px] text-muted">{t('Enregistré')}</span>}
            <a
              href="/api/store-pack"
              download="store-pack.json"
              className="ms-auto inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12.5px] text-muted transition-colors hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-line"
            >
              <Download className="h-3.5 w-3.5" strokeWidth={2} />
              {t('Télécharger la configuration')}
            </a>
          </div>
        </div>
      </div>
    </section>
  )
}
