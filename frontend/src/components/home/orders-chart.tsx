import { useEffect, useId, useRef, useState } from 'react'
import { usePreferences } from '@/lib/i18n'
import type { DailyPoint } from '@/lib/data'

/**
 * Orders per day — one series, one hue (the accent), no legend.
 * Thin bars with 4px rounded tops sitting on the baseline, 2px gaps,
 * recessive axis, a tooltip on hover/focus, and a screen-reader table.
 */
const HEIGHT = 140
const TOP_PAD = 14
const RADIUS = 4

function roundedTopBar(x: number, y: number, w: number, h: number) {
  const r = Math.min(RADIUS, w / 2, h)
  const base = y + h
  return `M${x},${base} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${base} Z`
}

/** currency: null when orders mix currencies — the tooltip then shows counts only. */
export function OrdersChart({ data, currency }: { data: DailyPoint[]; currency: string | null }) {
  const { t, formatDate, formatNumber } = usePreferences()
  const [hover, setHover] = useState<number | null>(null)
  const titleId = useId()
  const boxRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(600)

  // Draw at the real pixel width so bars, radii and text keep their size.
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => setWidth(Math.max(240, Math.round(entry.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const n = data.length
  const max = Math.max(1, ...data.map((d) => d.orders))
  const total = data.reduce((s, d) => s + d.orders, 0)
  const slot = width / Math.max(n, 1)
  const gap = 2
  const barW = Math.max(3, Math.min(22, slot - gap))
  const plotH = HEIGHT - TOP_PAD
  const day = (iso: string) => formatDate(`${iso}T12:00:00Z`, { day: 'numeric', month: 'short', timeZone: 'UTC' })
  const labelIdx = n > 1 ? [0, Math.floor((n - 1) / 2), n - 1] : [0]
  const active = hover != null ? data[hover] : null

  return (
    <div ref={boxRef} dir="ltr" className="relative">
      <svg
        width={width}
        height={HEIGHT + 22}
        viewBox={`0 0 ${width} ${HEIGHT + 22}`}
        className="block overflow-visible rounded-md outline-none focus-visible:ring-2 focus-visible:ring-accent-line"
        role="img"
        aria-labelledby={titleId}
        tabIndex={0}
        onMouseLeave={() => setHover(null)}
        onFocus={() => setHover((h) => h ?? n - 1)}
        onBlur={() => setHover(null)}
        onKeyDown={(e) => {
          // One tab stop; arrows move between days (keyboard twin of hover).
          if (e.key === 'ArrowLeft') { e.preventDefault(); setHover((h) => Math.max(0, (h ?? n) - 1)) }
          if (e.key === 'ArrowRight') { e.preventDefault(); setHover((h) => Math.min(n - 1, (h ?? -1) + 1)) }
          if (e.key === 'Escape') setHover(null)
        }}
      >
        <title id={titleId}>{t('{count} commandes sur {days} jours', { count: total, days: n })}</title>
        {/* Recessive gridline at the max value. */}
        <line x1={0} x2={width} y1={TOP_PAD} y2={TOP_PAD} className="stroke-line" strokeDasharray="2 4" />
        <text x={0} y={TOP_PAD - 4} className="fill-muted font-mono text-[10px]">{formatNumber(max)}</text>
        {data.map((d, i) => {
          const h = d.orders > 0 ? Math.max(3, (d.orders / max) * plotH) : 0
          const x = i * slot + (slot - barW) / 2
          return (
            <g key={d.day}>
              {h > 0 && (
                <path
                  d={roundedTopBar(x, HEIGHT - h, barW, h)}
                  className="fill-accent transition-opacity"
                  opacity={hover == null || hover === i ? 1 : 0.45}
                />
              )}
              {/* Hit target: the whole column, bigger than the mark. */}
              <rect
                x={i * slot}
                y={0}
                width={slot}
                height={HEIGHT}
                fill="transparent"
                onMouseEnter={() => setHover(i)}
              />
            </g>
          )
        })}
        <line x1={0} x2={width} y1={HEIGHT} y2={HEIGHT} className="stroke-line-strong" />
        {labelIdx.map((i) => (
          <text
            key={i}
            x={i * slot + slot / 2}
            y={HEIGHT + 16}
            textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}
            className="fill-muted font-mono text-[10px]"
          >
            {data[i] ? day(data[i].day) : ''}
          </text>
        ))}
      </svg>

      {active && hover != null && (
        <div
          role="status"
          className="pointer-events-none absolute top-0 z-10 -translate-x-1/2 whitespace-nowrap rounded-lg border border-line-strong bg-panel-2 px-2.5 py-1.5 text-[12px] shadow-lg"
          style={{ left: Math.min(width - 70, Math.max(70, (hover + 0.5) * slot)) }}
        >
          <span className="block font-medium text-ink">{day(active.day)}</span>
          <span className="block font-mono text-ink-2">
            {t('{count} commandes', { count: active.orders })}
            {active.revenue > 0 && currency ? ` · ${formatNumber(active.revenue)} ${currency}` : ''}
          </span>
        </div>
      )}

      <table className="sr-only">
        <caption>{t('Commandes par jour')}</caption>
        <thead><tr><th>{t('Jour')}</th><th>{t('Commandes')}</th><th>{t('Revenu')}</th></tr></thead>
        <tbody>
          {data.map((d) => (
            <tr key={d.day}><td>{day(d.day)}</td><td>{d.orders}</td><td>{d.revenue}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
