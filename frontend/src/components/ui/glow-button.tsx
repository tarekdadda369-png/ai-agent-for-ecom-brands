import { forwardRef, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

type Variant = 'amber' | 'accent' | 'ghost'

interface GlowButtonProps {
  children: ReactNode
  icon?: ReactNode
  variant?: Variant
  onClick?: () => void
  className?: string
  ariaLabel?: string
}

const variantClasses: Record<Variant, string> = {
  amber:
    'text-amber-ink border-amber-line bg-gradient-to-br from-amber-soft to-transparent shadow-[0_0_18px_rgba(232,168,84,0.13),0_1px_0_rgba(255,255,255,0.09)_inset] light:shadow-[0_0_14px_rgba(166,106,15,0.12)] hover:shadow-[0_0_30px_rgba(232,168,84,0.26),0_1px_0_rgba(255,255,255,0.12)_inset] light:hover:shadow-[0_0_18px_rgba(166,106,15,0.18)]',
  accent: 'text-accent-ink border-accent-line bg-gradient-to-br from-accent-soft to-transparent shadow-[0_0_18px_rgba(103,199,232,0.13),0_1px_0_rgba(255,255,255,0.09)_inset] light:shadow-[0_0_14px_rgba(14,134,188,0.12)] hover:shadow-[0_0_30px_rgba(103,199,232,0.26),0_1px_0_rgba(255,255,255,0.12)_inset] light:hover:shadow-[0_0_18px_rgba(14,134,188,0.18)]',
  ghost:
    'text-muted border-line bg-white/[0.03] light:bg-black/[0.04] shadow-none hover:text-ink hover:border-line-strong light:hover:bg-black/[0.07]',
}

const glareClasses: Record<Variant, string> = {
  amber: 'from-transparent via-[rgba(255,236,205,0.22)] to-transparent',
  accent: 'from-transparent via-[rgba(220,255,240,0.2)] to-transparent',
  ghost: 'from-transparent via-white/10 to-transparent',
}

/**
 * Adapted from 21st.dev/@waleedkibhen glow-button (retrieved via MCP):
 * glare sweep on hover, soft press spring on click, `data-state` pulse.
 */
export const GlowButton = forwardRef<HTMLButtonElement, GlowButtonProps>(
  ({ children, icon, variant = 'amber', onClick, className, ariaLabel }, ref) => {
    const [clicked, setClicked] = useState(false)

    return (
      <button
        ref={ref}
        type="button"
        aria-label={ariaLabel}
        data-state={clicked ? 'clicked' : undefined}
        onClick={() => {
          setClicked(true)
          setTimeout(() => setClicked(false), 200)
          onClick?.()
        }}
        className={cn(
          'group relative inline-flex min-h-11 items-center gap-2 overflow-hidden rounded-xl px-4 py-2 text-[12.5px] font-semibold',
          'transition-[transform,box-shadow] duration-200 ease-[cubic-bezier(0.34,1.4,0.64,1)]',
          'active:scale-[0.94] data-[state=clicked]:scale-[0.94]',
          variantClasses[variant],
          className,
        )}
      >
        <span
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-0 -translate-x-[130%] skew-x-[-14deg]',
            'bg-gradient-to-r transition-transform duration-700 ease-[cubic-bezier(0.22,1,0.36,1)]',
            'group-hover:translate-x-[130%]',
            glareClasses[variant],
          )}
        />
        {icon}
        <span className="relative z-[1] whitespace-nowrap">{children}</span>
      </button>
    )
  },
)
GlowButton.displayName = 'GlowButton'
