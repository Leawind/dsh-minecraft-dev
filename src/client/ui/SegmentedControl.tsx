// SegmentedControl: a tablist of equal-width segments with one sliding
// indicator, copied from SegmentedControl.tsx and SegmentedControl.module.css of
// the host client UI primitives package. The owner holds the selection and
// localizes every label; there is no panel here for aria-controls to point at.

import type { CSSProperties, KeyboardEvent } from 'react'
import { cx } from './class-names.ts'
import { React } from './react.ts'

/** One segment of a segmented control. */
export interface SegmentedControlOption<Value extends string> {
	value: Value
	label: string
	disabled?: boolean
	title?: string
}

export const SEGMENTED_CONTROL_CSS = `
.mcd-ui-segments { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
.mcd-ui-segments-indicator { position: absolute; top: 4px; left: 4px; width: calc((100% - 8px - 2px * (var(--mcd-ui-segment-count) - 1)) / var(--mcd-ui-segment-count)); height: calc(100% - 8px); border: 0; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft); transform: translateX(calc(var(--mcd-ui-segment-index) * (100% + 2px))); transition: transform 160ms ease; pointer-events: none; }
.mcd-ui-segments-tab { box-sizing: border-box; position: relative; z-index: 1; height: 28px; padding: 0 16px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 500; white-space: nowrap; cursor: pointer; transition: color 120ms ease; }
.mcd-ui-segments-tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
@media (hover: hover) { .mcd-ui-segments-tab:hover:not(:disabled) { color: var(--dsw-alias-label-primary); } }
.mcd-ui-segments-tab:disabled { cursor: default; opacity: 0.4; }
.mcd-ui-segments-tab:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .mcd-ui-segments-indicator, .mcd-ui-segments-tab { transition: none; } }
`

/** The keys that walk the tablist, per the WAI-ARIA tabs pattern. */
type WalkKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Home' | 'End'

function isWalkKey(key: string): key is WalkKey {
	return (
		key === 'ArrowLeft' ||
		key === 'ArrowRight' ||
		key === 'ArrowUp' ||
		key === 'ArrowDown' ||
		key === 'Home' ||
		key === 'End'
	)
}

/** The enabled option a walk key lands on, wrapping around the list. */
function walk<Value extends string>(
	options: readonly SegmentedControlOption<Value>[],
	from: number,
	key: WalkKey,
): SegmentedControlOption<Value> | undefined {
	const enabled = options.filter((option) => option.disabled !== true)
	if (key === 'Home') return enabled[0]
	if (key === 'End') return enabled[enabled.length - 1]
	const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
	const count = options.length
	for (let offset = 1; offset < count; offset += 1) {
		const candidate = options[(((from + step * offset) % count) + count) % count]
		if (candidate !== undefined && candidate.disabled !== true) return candidate
	}
	return undefined
}

export function SegmentedControl<Value extends string>({
	value,
	options,
	onChange,
	label,
	disabled = false,
	className,
}: {
	value: Value
	options: readonly SegmentedControlOption<Value>[]
	onChange: (next: Value) => void
	label: string
	disabled?: boolean
	className?: string | undefined
}) {
	const list = React.useRef<HTMLDivElement | null>(null)
	const selected = options.findIndex((option) => option.value === value)

	// A walk key reports the next value and the owner re-renders with it; the
	// keyboard then follows the selection so the roving tabindex stays usable.
	React.useEffect(() => {
		const root = list.current
		if (root === null || !root.contains(document.activeElement)) return
		root.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')?.focus()
	}, [value])

	const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
		if (!isWalkKey(event.key)) return
		event.preventDefault()
		const target = walk(options, selected, event.key)
		if (target !== undefined && target.value !== value) onChange(target.value)
	}

	const indicator = {
		'--mcd-ui-segment-count': String(options.length),
		'--mcd-ui-segment-index': String(selected),
	} as CSSProperties

	return (
		<div ref={list} role="tablist" aria-label={label} className={cx('mcd-ui-segments', className)} style={indicator}>
			<span aria-hidden="true" className="mcd-ui-segments-indicator" />
			{options.map((option) => {
				const active = option.value === value
				return (
					<button
						key={option.value}
						type="button"
						role="tab"
						aria-selected={active}
						tabIndex={active ? 0 : -1}
						disabled={disabled || option.disabled === true}
						title={option.title}
						className="mcd-ui-segments-tab"
						onClick={() => {
							if (!active) onChange(option.value)
						}}
						onKeyDown={onKeyDown}
					>
						{option.label}
					</button>
				)
			})}
		</div>
	)
}
