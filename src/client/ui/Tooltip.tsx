// Tooltip: hover/focus bubble, copied from the trigger and bubble parts of
// Tooltip.tsx and Tooltip.module.css of the host client UI primitives package.
// The bubble is absolutely positioned inside the wrapper (the host package
// portals it to the body and flips sides around the viewport) and only the four
// side placements are kept. Because an absolutely positioned bubble is cropped
// by a scrolling ancestor, the caller picks the side that fits the box it sits
// in rather than relying on viewport fitting.

import type { ReactElement } from 'react'
import { cx } from './class-names.ts'
import { React } from './react.ts'

/** Where the bubble sits relative to its anchor. */
export type TooltipSide = 'right' | 'left' | 'top' | 'bottom'

export const TOOLTIP_CSS = `
.mcd-ui-tooltip { position: relative; display: inline-flex; align-items: center; }
.mcd-ui-tooltip-bubble { position: absolute; z-index: 100; width: max-content; max-width: min(50vw, 280px); padding: 3px 7px; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-tooltip-bg); color: var(--dsw-alias-tooltip-label); font-size: 13px; line-height: 20px; white-space: pre-line; overflow-wrap: break-word; pointer-events: none; }
.mcd-ui-tooltip-bubble[data-side='right'] { left: calc(100% + 8px); top: 50%; transform: translateY(-50%); }
.mcd-ui-tooltip-bubble[data-side='left'] { right: calc(100% + 8px); top: 50%; transform: translateY(-50%); }
.mcd-ui-tooltip-bubble[data-side='bottom'] { top: calc(100% + 8px); left: 50%; transform: translateX(-50%); }
.mcd-ui-tooltip-bubble[data-side='top'] { bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%); }
`

export function Tooltip({
	label,
	side = 'right',
	className,
	children,
}: {
	label: string
	side?: TooltipSide
	className?: string | undefined
	children: ReactElement<{ 'aria-describedby'?: string | undefined }>
}) {
	const id = React.useId()
	const [visible, setVisible] = React.useState(false)
	const show = (): void => setVisible(true)
	const hide = (): void => setVisible(false)
	return (
		<span
			className={cx('mcd-ui-tooltip', className)}
			onPointerEnter={show}
			onPointerLeave={hide}
			onFocus={show}
			onBlur={hide}
		>
			{React.cloneElement(children, { 'aria-describedby': visible ? id : undefined })}
			{visible ? (
				<span id={id} role="tooltip" className="mcd-ui-tooltip-bubble" data-side={side}>
					{label}
				</span>
			) : null}
		</span>
	)
}
