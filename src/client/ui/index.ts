// The plugin's own controls, one file per control, each copied from the matching
// component of the host client UI primitives package so the page does not import
// one: a host upgrade that changes or drops a component would otherwise blank
// the whole slot entry.

import { BUTTON_CSS } from './Button.tsx'
import { INPUT_CSS } from './Input.tsx'
import { MENU_CSS } from './Menu.tsx'
import { MODAL_CSS } from './Modal.tsx'
import { SEGMENTED_CONTROL_CSS } from './SegmentedControl.tsx'
import { STATE_DOT_CSS } from './StateDot.tsx'
import { SWITCH_CSS } from './Switch.tsx'
import { TOOLTIP_CSS } from './Tooltip.tsx'

export { Button, type ButtonVariant } from './Button.tsx'
export { Input } from './Input.tsx'
export { Menu, type MenuItem } from './Menu.tsx'
export { Modal } from './Modal.tsx'
export { SegmentedControl, type SegmentedControlOption } from './SegmentedControl.tsx'
export { StateDot, type StateDotState } from './StateDot.tsx'
export { Switch } from './Switch.tsx'
export { Tooltip, type TooltipSide } from './Tooltip.tsx'
export {
	IconArrowUpOutlineRegular,
	IconCheckOutlineRegular,
	IconChevronDownOutlineRegular,
	IconChevronsUpDownOutlineRegular,
	IconCloseOutlineRegular,
	IconEditOutlineRegular,
	IconFlatListOutlineRegular,
	IconFolderOutlineRegular,
	IconInfoOutlineRegular,
	IconMaximizeOutlineRegular,
	IconMinimizeOutlineRegular,
	IconPlayOutlineRegular,
	IconPlusOutlineRegular,
	IconRefreshOutlineRegular,
	IconStopFillRegular,
	IconTrashOutlineRegular,
} from './icons.tsx'

/** Every control's styles, injected once by the page into a `<style>` element. */
export const UI_CSS = [
	BUTTON_CSS,
	INPUT_CSS,
	MENU_CSS,
	MODAL_CSS,
	SEGMENTED_CONTROL_CSS,
	STATE_DOT_CSS,
	SWITCH_CSS,
	TOOLTIP_CSS,
].join('\n')
