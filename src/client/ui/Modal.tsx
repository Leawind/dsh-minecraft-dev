// Modal: centered dialog over a dimmed page, copied from Modal.tsx,
// Modal.module.css and useModalLayer.ts of the host client UI primitives
// package: the card is portaled to a host div appended to document.body and
// removed with the dialog, because a fixed-position overlay opened from the
// composer would otherwise be clipped to that seat. It keeps the same keyboard
// contract for the one dialog that is open: Escape closes, Tab stays inside the
// card, focus enters the marked control and returns to the invoking control.

import type { ReactNode } from 'react'
import { cx } from './class-names.ts'
import { IconCloseOutlineRegular } from './icons.tsx'
import { React, ReactDOM } from './react.ts'

export const MODAL_CSS = `
.mcd-ui-modal-root { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; }
.mcd-ui-modal-mask { position: absolute; inset: 0; background: var(--dsw-alias-bg-mask-1); backdrop-filter: var(--dsw-mask-blur); }
.mcd-ui-modal { box-sizing: border-box; position: relative; z-index: 1; display: flex; flex-direction: column; gap: 20px; width: min(380px, 100%); max-height: 100%; padding: 0 0 24px; overflow: hidden; border: 0; border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.mcd-ui-modal:focus { outline: none; }
.mcd-ui-modal-content { display: flex; flex-direction: column; min-height: 0; width: 100%; overflow-y: auto; }
.mcd-ui-modal-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 22px 14px 12px 24px; }
.mcd-ui-modal-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.mcd-ui-modal-close { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: none; border-radius: var(--dsw-radius-sm); background: transparent; cursor: pointer; color: var(--dsw-alias-label-secondary); }
.mcd-ui-modal-close:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.mcd-ui-modal-body { display: flex; flex-direction: column; min-width: 0; margin-top: 20px; padding: 0 24px; }
.mcd-ui-modal-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 24px; }
`

/** Everything inside a dialog that the Tab key can reach. */
const FOCUSABLE =
	'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]'

export function Modal({
	open,
	onClose,
	title,
	headerExtra,
	closeLabel,
	children,
	footer,
	className,
	contentClassName,
}: {
	open: boolean
	onClose: () => void
	title: string
	/** Status or actions that sit in the title row, before the close button. */
	headerExtra?: ReactNode
	closeLabel: string
	children?: ReactNode
	footer?: ReactNode
	className?: string | undefined
	contentClassName?: string | undefined
}) {
	const dialog = React.useRef<HTMLDivElement | null>(null)
	const titleId = React.useId()
	const close = React.useRef(onClose)
	close.current = onClose
	const restore = React.useRef<HTMLElement | null>(null)

	// Only the open dialog listens: Escape closes it, Tab wraps inside the card,
	// and the control that opened it gets the keyboard back on the way out.
	React.useEffect(() => {
		if (!open) return
		const element = dialog.current
		if (element === null) return
		restore.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
		const reachable = (): HTMLElement[] => Array.from(element.querySelectorAll<HTMLElement>(FOCUSABLE))
		const initial = element.querySelector<HTMLElement>('[data-modal-autofocus]') ?? reachable()[0] ?? element
		initial.focus()
		const keydown = (event: KeyboardEvent): void => {
			if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return
			if (event.key === 'Escape' && !event.shiftKey) {
				event.preventDefault()
				if (!event.repeat) close.current()
				return
			}
			if (event.key !== 'Tab') return
			const items = reachable()
			const first = items[0] ?? element
			const last = items[items.length - 1] ?? element
			const active = document.activeElement
			const atEdge = event.shiftKey ? active === first : active === last
			if (active === element || element.contains(active) === false || atEdge) {
				event.preventDefault()
				;(event.shiftKey ? last : first).focus()
			}
		}
		document.addEventListener('keydown', keydown, true)
		return () => {
			document.removeEventListener('keydown', keydown, true)
			const target = restore.current
			restore.current = null
			if (target !== null && target.isConnected) target.focus()
		}
	}, [open])

	// The composer seat carries `will-change: transform`, which turns it into the
	// containing block for a fixed-position descendant; a dialog opened from there
	// would be clipped to the seat. The host's own Modal portals for this reason,
	// so this one does too, and the host div leaves with the dialog.
	const [host] = React.useState(() => (typeof document === 'undefined' ? null : document.createElement('div')))
	React.useEffect(() => {
		if (host === null) return undefined
		document.body.append(host)
		return () => host.remove()
	}, [host])

	if (!open) return null

	const dialogTree = (
		<div className="mcd-ui-modal-root" role="presentation">
			<div className="mcd-ui-modal-mask" aria-hidden="true" onClick={onClose} />
			<div
				ref={dialog}
				tabIndex={-1}
				className={cx('mcd-ui-modal', className)}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
			>
				<div className={cx('mcd-ui-modal-content', contentClassName)}>
					<div className="mcd-ui-modal-header">
						<h2 id={titleId} className="mcd-ui-modal-title">
							{title}
						</h2>
						{headerExtra === undefined ? null : headerExtra}
						<button type="button" className="mcd-ui-modal-close" aria-label={closeLabel} onClick={onClose}>
							<IconCloseOutlineRegular size={14} />
						</button>
					</div>
					{children === undefined ? null : <div className="mcd-ui-modal-body">{children}</div>}
				</div>
				{footer === undefined ? null : <div className="mcd-ui-modal-footer">{footer}</div>}
			</div>
		</div>
	)

	return host === null ? dialogTree : ReactDOM.createPortal(dialogTree, host)
}
