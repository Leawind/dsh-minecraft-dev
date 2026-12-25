// StateDot: run-state indicator, copied from StateDot.tsx and StateDot.module.css
// of the host client UI primitives package. Solid states paint a dot in the state
// colour; the running state is a rotating arc. Only the compact dot appearance
// is kept, since the step appearance belongs to a wizard this page has none of.

import type { CSSProperties } from 'react'
import { cx } from './class-names.ts'
import { React } from './react.ts'

/** Which semantic state the dot shows. */
export type StateDotState = 'done' | 'warning' | 'ongoing' | 'error' | 'idle'

export const STATE_DOT_CSS = `
.mcd-ui-state-dot { position: relative; display: inline-block; flex: none; }
.mcd-ui-state-dot::after { content: ''; position: absolute; inset: 20%; border-radius: 50%; background: currentColor; }
.mcd-ui-state-dot[data-state='done'] { color: var(--dsw-alias-state-success-primary); }
.mcd-ui-state-dot[data-state='warning'] { color: var(--dsw-alias-state-warn-primary); }
.mcd-ui-state-dot[data-state='error'] { color: var(--dsw-alias-state-error-primary); }
.mcd-ui-state-dot[data-state='idle'] { color: var(--dsw-alias-state-idle-primary); }
.mcd-ui-state-spinner { flex: none; color: var(--dsw-alias-label-tertiary); }
.mcd-ui-state-spinner-motion { transform-origin: center; animation: mcd-ui-state-spin 1.5s linear infinite; }
.mcd-ui-state-spinner-track, .mcd-ui-state-spinner-arc { fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; }
.mcd-ui-state-spinner-track { opacity: 0.25; }
.mcd-ui-state-spinner-arc { stroke-dasharray: 12 150; animation: mcd-ui-state-dash 1.5s ease-in-out infinite; }
@keyframes mcd-ui-state-spin { to { transform: rotate(360deg); } }
@keyframes mcd-ui-state-dash {
	0% { stroke-dasharray: 12 150; stroke-dashoffset: 0; }
	50% { stroke-dasharray: 24 150; stroke-dashoffset: -6; }
	100% { stroke-dasharray: 12 150; stroke-dashoffset: 0; }
}
@media (prefers-reduced-motion: reduce) {
	.mcd-ui-state-spinner-motion, .mcd-ui-state-spinner-arc { animation: none; }
	.mcd-ui-state-spinner-arc { stroke-dasharray: 18 150; stroke-dashoffset: -3; }
}
`

export function StateDot({
	state,
	size,
	className,
}: {
	state: StateDotState
	size?: number | undefined
	className?: string | undefined
}) {
	const edge = size ?? (state === 'ongoing' ? 14 : 10)
	if (state === 'ongoing') {
		return (
			<svg
				className={cx('mcd-ui-state-spinner', className)}
				data-state="ongoing"
				width={edge}
				height={edge}
				viewBox="0 0 24 24"
				aria-hidden="true"
			>
				<g className="mcd-ui-state-spinner-motion">
					<circle className="mcd-ui-state-spinner-track" cx="12" cy="12" r="9.5" />
					<circle className="mcd-ui-state-spinner-arc" cx="12" cy="12" r="9.5" />
				</g>
			</svg>
		)
	}
	const box: CSSProperties = { width: edge, height: edge }
	return <span className={cx('mcd-ui-state-dot', className)} data-state={state} style={box} aria-hidden="true" />
}
