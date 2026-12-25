// Input: one-line text field, copied from Input.tsx and Input.module.css of the
// host client UI primitives package. The wrapper span carries the class the
// caller uses for layout, the native input carries the field styling.

import type { InputHTMLAttributes } from 'react'
import { cx } from './class-names.ts'
import { React } from './react.ts'

export const INPUT_CSS = `
.mcd-ui-input { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.mcd-ui-input:focus-within { border-color: var(--dsw-alias-state-business-primary); }
.mcd-ui-input-field { flex: 1 1 auto; min-width: 0; border: none; outline: none; background: transparent; font-family: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); }
.mcd-ui-input-field::placeholder { color: var(--dsw-alias-label-dimmed); }
.mcd-ui-input-field:disabled { color: var(--dsw-alias-label-tertiary); cursor: not-allowed; }
`

export function Input({
	className,
	...rest
}: { className?: string | undefined } & InputHTMLAttributes<HTMLInputElement>) {
	return (
		<span className={cx('mcd-ui-input', className)}>
			<input className="mcd-ui-input-field" {...rest} />
		</span>
	)
}
