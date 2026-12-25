// Button: the plugin's own button atom, copied from the markup, variants and
// tokens of the host client UI primitives package (Button.tsx and
// Button.module.css of 0.2.2-rc.5). Only the variants this page uses are kept.

import type { ButtonHTMLAttributes, ReactNode } from 'react'
import { cx } from './class-names.ts'
import { React } from './react.ts'

/** Visual family, each backed by its --dsw-alias-button-* token family. */
export type ButtonVariant = 'primary' | 'ghost' | 'outline'

export const BUTTON_CSS = `
.mcd-ui-button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: none; border-radius: var(--dsw-radius-md); cursor: pointer; font-family: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); background: transparent; padding: 0 14px; }
.mcd-ui-button:disabled { cursor: not-allowed; opacity: 0.4; }
.mcd-ui-button-md { height: 36px; }
.mcd-ui-button-sm { height: 28px; font-size: 12px; line-height: 18px; padding: 0 10px; border-radius: var(--dsw-radius-sm); }
.mcd-ui-button-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.mcd-ui-button-ghost:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.mcd-ui-button-outline { border: 0.5px solid transparent; background: transparent; box-shadow: inset 0 0 0 0.5px var(--mcd-ui-button-outline-color, var(--dsw-alias-border-l3)); }
.mcd-ui-button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.mcd-ui-button-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; }
`

export function Button({
	variant = 'ghost',
	size = 'md',
	icon,
	className,
	children,
	...rest
}: {
	variant?: ButtonVariant
	size?: 'md' | 'sm'
	icon?: ReactNode
	className?: string | undefined
	children?: ReactNode
} & ButtonHTMLAttributes<HTMLButtonElement>) {
	return (
		<button
			type="button"
			className={cx('mcd-ui-button', `mcd-ui-button-${variant}`, `mcd-ui-button-${size}`, className)}
			{...rest}
		>
			{icon === undefined ? null : <span className="mcd-ui-button-icon">{icon}</span>}
			{children}
		</button>
	)
}
