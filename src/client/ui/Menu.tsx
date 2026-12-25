// Menu: an anchored dropdown list, reworked from Menu.tsx and Menu.module.css of
// the host client UI primitives package. That package is a full menu system
// (submenus, shortcuts, icon columns, cursor-anchored popups, a pointer grace
// period); this page only ever shows one flat, scrolling list of workspaces, so
// the control here is a listbox: the trigger announces aria-haspopup="listbox",
// the rows are role="option" with the current one marked, the arrow keys walk
// them, Enter or a click selects, and Escape or a press outside closes. The
// list is absolutely positioned inside the wrapper instead of portaled to the
// body, so it needs no viewport fitting and cannot cover the trigger.

import type { KeyboardEvent as ReactKeyboardEvent, ReactElement, ReactNode } from 'react'
import { cx } from './class-names.ts'
import { IconCheckOutlineRegular } from './icons.tsx'
import { React } from './react.ts'

/** One selectable row. */
export interface MenuItem {
	id: string
	label: ReactNode
}

export const MENU_CSS = `
.mcd-ui-menu { position: relative; display: inline-flex; }
.mcd-ui-menu-list { position: absolute; top: calc(100% + 4px); right: 0; z-index: 100; box-sizing: border-box; display: flex; flex-direction: column; gap: 2px; min-width: min(260px, calc(100vw - 24px)); max-width: min(360px, calc(100vw - 24px)); max-height: 320px; overflow-y: auto; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.mcd-ui-menu-option { display: flex; align-items: center; gap: 6px; box-sizing: border-box; width: 100%; min-height: 34px; padding: 6px 8px; border: none; border-radius: var(--dsw-radius-md); background: transparent; cursor: pointer; font-family: inherit; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); text-align: left; }
@media (hover: hover) { .mcd-ui-menu-option:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.mcd-ui-menu-option:focus-visible { background: var(--dsw-alias-interactive-bg-hover); outline: none; }
.mcd-ui-menu-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mcd-ui-menu-check { flex: none; display: inline-flex; align-items: center; color: var(--dsw-alias-label-primary); }
`

/** The four keys that walk the list. */
function walkKey(key: string): boolean {
	return key === 'ArrowDown' || key === 'ArrowUp' || key === 'Home' || key === 'End'
}

export function Menu({
	open,
	anchor,
	items,
	selectedId,
	onSelect,
	onClose,
	className,
}: {
	open: boolean
	anchor: ReactElement
	items: readonly MenuItem[]
	selectedId?: string | undefined
	onSelect: (id: string) => void
	onClose: () => void
	className?: string | undefined
}) {
	const root = React.useRef<HTMLSpanElement | null>(null)
	const list = React.useRef<HTMLDivElement | null>(null)
	const listId = React.useId()
	const close = React.useRef(onClose)
	close.current = onClose

	const trigger = (): HTMLElement | null => root.current?.querySelector<HTMLElement>('button') ?? null

	// Opening hands the keyboard to the row that is already chosen, so the
	// walk starts from what the page is showing.
	React.useEffect(() => {
		if (!open) return
		const element = list.current
		if (element === null) return
		const options = Array.from(element.querySelectorAll<HTMLElement>('[role="option"]'))
		const current = options.find((option) => option.getAttribute('aria-selected') === 'true') ?? options[0]
		current?.focus()
	}, [open])

	// A press anywhere else withdraws the list; the trigger is inside the
	// wrapper, so pressing it again reaches its own toggle instead.
	React.useEffect(() => {
		if (!open) return
		const onPointerDown = (event: PointerEvent): void => {
			if (event.target instanceof Node && root.current?.contains(event.target) === true) return
			close.current()
		}
		document.addEventListener('pointerdown', onPointerDown)
		return () => document.removeEventListener('pointerdown', onPointerDown)
	}, [open])

	const onKeyDown = (event: ReactKeyboardEvent<HTMLSpanElement>): void => {
		if (!open) return
		if (event.key === 'Escape') {
			event.preventDefault()
			event.stopPropagation()
			onClose()
			trigger()?.focus()
			return
		}
		if (event.key === 'Tab') {
			onClose()
			return
		}
		if (!walkKey(event.key)) return
		const options = Array.from(list.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])
		if (options.length === 0) return
		event.preventDefault()
		const from = options.indexOf(document.activeElement as HTMLElement)
		const next =
			event.key === 'Home'
				? 0
				: event.key === 'End'
					? options.length - 1
					: from < 0
						? event.key === 'ArrowDown'
							? 0
							: options.length - 1
						: (from + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length
		options[next]?.focus()
	}

	return (
		<span ref={root} className={cx('mcd-ui-menu', className)} onKeyDown={onKeyDown}>
			{React.cloneElement(anchor, {
				'aria-haspopup': 'listbox',
				'aria-expanded': open,
				'aria-controls': open ? listId : undefined,
			})}
			{open ? (
				<div ref={list} id={listId} role="listbox" className="mcd-ui-menu-list">
					{items.map((item) => (
						<button
							key={item.id}
							type="button"
							role="option"
							aria-selected={item.id === selectedId}
							tabIndex={-1}
							className="mcd-ui-menu-option"
							onClick={() => {
								onSelect(item.id)
								// The rows leave with the list; hand the keyboard back to
								// the trigger instead of dropping it on the page body.
								trigger()?.focus()
							}}
						>
							<span className="mcd-ui-menu-label">{item.label}</span>
							{item.id === selectedId ? (
								<span className="mcd-ui-menu-check" aria-hidden="true">
									<IconCheckOutlineRegular size={14} />
								</span>
							) : null}
						</button>
					))}
				</div>
			) : null}
		</span>
	)
}
