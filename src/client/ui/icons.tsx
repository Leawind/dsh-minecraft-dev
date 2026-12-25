// The few glyphs the settings page needs, drawn here so the client half owns
// its artwork: one inline SVG per icon, stroked in `currentColor`.

import type { SVGProps } from 'react'
import { React } from './react.ts'

/** Props shared by every icon: the box it is drawn into, in pixels. */
interface IconProps {
	size?: number | undefined
}

function stroke(size: number): SVGProps<SVGSVGElement> {
	return {
		width: size,
		height: size,
		viewBox: '0 0 24 24',
		fill: 'none',
		stroke: 'currentColor',
		strokeWidth: 1.6,
		strokeLinecap: 'round',
		strokeLinejoin: 'round',
		'aria-hidden': true,
	}
}

export function IconPlayOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M8 5.2 19 12 8 18.8Z" />
		</svg>
	)
}

export function IconStopFillRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<rect x="7" y="7" width="10" height="10" rx="1.6" fill="currentColor" stroke="none" />
		</svg>
	)
}

export function IconArrowUpOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M12 19V5" />
			<path d="M6.5 10.5 12 5l5.5 5.5" />
		</svg>
	)
}

export function IconPlusOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M12 5v14M5 12h14" />
		</svg>
	)
}

export function IconRefreshOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
			<path d="M19.5 4.5V10H14" />
		</svg>
	)
}

export function IconEditOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M4 20l.9-4.2L15.6 5.1a2.2 2.2 0 0 1 3.1 3.1L8 18.9 4 20Z" />
			<path d="M13.9 6.8l3.1 3.1" />
		</svg>
	)
}

export function IconTrashOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M4.5 7h15" />
			<path d="M9.5 7V4.9h5V7" />
			<path d="M6.6 7l.9 12.4h9.1L17.4 7" />
			<path d="M10.2 10.5v5.6M13.8 10.5v5.6" />
		</svg>
	)
}

export function IconFlatListOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M4 7h16M4 12h16M4 17h9" />
		</svg>
	)
}

export function IconInfoOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<circle cx="12" cy="12" r="8.2" />
			<path d="M12 11.4v5.2" />
			<circle cx="12" cy="8.2" r="1" fill="currentColor" stroke="none" />
		</svg>
	)
}

export function IconChevronsUpDownOutlineRegular({ size = 16 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M8.4 9.4 12 5.6l3.6 3.8" />
			<path d="M8.4 14.6 12 18.4l3.6-3.8" />
		</svg>
	)
}

export function IconCheckOutlineRegular({ size = 14 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M5 12.4 9.4 17 19 6.8" />
		</svg>
	)
}

export function IconCloseOutlineRegular({ size = 14 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M6 6l12 12M18 6 6 18" />
		</svg>
	)
}

export function IconMaximizeOutlineRegular({ size = 14 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M9 4H4v5" />
			<path d="M15 4h5v5" />
			<path d="M20 15v5h-5" />
			<path d="M4 15v5h5" />
		</svg>
	)
}

export function IconMinimizeOutlineRegular({ size = 14 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M9 4v5H4" />
			<path d="M15 4v5h5" />
			<path d="M20 15h-5v5" />
			<path d="M4 15h5v5" />
		</svg>
	)
}

export function IconChevronDownOutlineRegular({ size = 14 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M6.5 9.5 12 15l5.5-5.5" />
		</svg>
	)
}

export function IconFolderOutlineRegular({ size = 14 }: IconProps) {
	return (
		<svg {...stroke(size)}>
			<path d="M3.5 6.5h6l1.8 2.2h9.2v8.3a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5Z" />
		</svg>
	)
}
