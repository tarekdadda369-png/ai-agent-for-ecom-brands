import { motion, useReducedMotion } from 'framer-motion'

/**
 * Product Control — official mark, used as provided (do not redraw).
 * The center circle is the lit system core; the broken ring with its satellite
 * dot orbits it. Colors come from the design tokens so the mark follows the
 * active theme (dark/light) and any future accent change.
 *
 * Animation is kind by design: the core breathes, a single spark orbits the
 * ring. Fully static when the user prefers reduced motion.
 */

const SPOKE = 'var(--color-spoke)'
const ACCENT = 'var(--color-accent)'

export function BrandLogo({ className }: { className?: string }) {
  const reduced = useReducedMotion()

  return (
    <svg viewBox="0 0 128 128" className={className} role="img" aria-label="Product Control">
      {/* broken ring — long arc (top → left → bottom) */}
      <path
        d="M 72.8 26.0 A 39 39 0 1 0 58.2 102.6"
        fill="none"
        stroke={SPOKE}
        strokeWidth="7.5"
        strokeLinecap="round"
      />
      {/* broken ring — short arc (right → bottom-right) */}
      <path
        d="M 101.3 52.6 A 39 39 0 0 1 92.1 91.1"
        fill="none"
        stroke={SPOKE}
        strokeWidth="7.5"
        strokeLinecap="round"
      />

      {/* satellite dot in the gap */}
      <motion.circle
        cx="92.5"
        cy="37.4"
        r="10"
        fill={SPOKE}
        animate={reduced ? {} : { scale: [1, 1.08, 1] }}
        transition={reduced ? undefined : { duration: 3.2, repeat: Infinity, ease: 'easeInOut' }}
        style={{ originX: '92.5px', originY: '37.4px' }}
      />

      {/* lit core: halo + solid center */}
      <motion.circle
        cx="64"
        cy="64"
        r="24"
        fill={ACCENT}
        opacity={reduced ? 0.3 : 0.45}
        animate={reduced ? {} : { scale: [1, 1.15, 1], opacity: [0.3, 0.55, 0.3] }}
        transition={reduced ? undefined : { duration: 3.2, repeat: Infinity, ease: 'easeInOut' }}
        style={{ originX: '64px', originY: '64px', filter: 'blur(7px)' }}
      />
      <motion.circle
        cx="64"
        cy="64"
        r="19.5"
        fill={ACCENT}
        animate={reduced ? {} : { scale: [1, 1.04, 1] }}
        transition={reduced ? undefined : { duration: 3.2, repeat: Infinity, ease: 'easeInOut' }}
        style={{ originX: '64px', originY: '64px' }}
      />

      {/* one spark orbiting the ring (crosses the gap — it is an orbit, not a pulse) */}
      {!reduced && (
        <motion.g
          animate={{ rotate: 360 }}
          transition={{ duration: 9, repeat: Infinity, ease: 'linear' }}
          style={{ originX: '64px', originY: '64px' }}
        >
          <circle cx="103" cy="64" r="3.4" fill={ACCENT} />
        </motion.g>
      )}
    </svg>
  )
}
