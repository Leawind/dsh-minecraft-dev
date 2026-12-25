// Switch: two-state toggle, copied from Switch.tsx and Switch.module.css of the
// host client UI primitives package. A native button, so Space and Enter both
// flip it without extra key handling; the visual state keys off aria-checked,
// so the picture cannot disagree with what assistive technology reads.

import { cx } from './class-names.ts'
import { React } from './react.ts'

export const SWITCH_CSS = `
.mcd-ui-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
.mcd-ui-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.mcd-ui-switch:disabled { cursor: default; opacity: 0.5; }
.mcd-ui-switch:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.mcd-ui-switch-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.mcd-ui-switch[aria-checked='false'] .mcd-ui-switch-thumb { background: var(--dsw-alias-switch-thumb); }
.mcd-ui-switch[aria-checked='true'] .mcd-ui-switch-thumb { transform: translateX(16px); }
@media (prefers-reduced-motion: reduce) { .mcd-ui-switch-thumb { transition: none; } }
`

export function Switch({
	checked,
	onChange,
	label,
	disabled = false,
	title,
	className,
}: {
	checked: boolean
	onChange: (next: boolean) => void
	label: string
	disabled?: boolean
	title?: string | undefined
	className?: string | undefined
}) {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			title={title}
			disabled={disabled}
			className={cx('mcd-ui-switch', className)}
			onClick={() => onChange(!checked)}
		>
			<span className="mcd-ui-switch-thumb" />
		</button>
	)
}
