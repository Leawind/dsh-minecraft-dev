/**
 * Terminal output to styled text: the game's logger already emits ANSI SGR
 * sequences (Fabric Loom's log4j2 layout styles timestamp, level, logger and
 * message), so the viewer reads those sequences instead of guessing a level
 * from the message text.
 */

export type AnsiColor = 'black' | 'red' | 'green' | 'yellow' | 'blue' | 'magenta' | 'cyan' | 'white'

/** The SGR attributes the log viewer renders. */
export interface AnsiStyle {
	color?: AnsiColor
	bold?: boolean
	dim?: boolean
	italic?: boolean
	underline?: boolean
}

export interface AnsiSpan {
	text: string
	style: AnsiStyle
}

const PALETTE: readonly AnsiColor[] = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']

function sameStyle(left: AnsiStyle, right: AnsiStyle): boolean {
	return (
		left.color === right.color &&
		left.bold === right.bold &&
		left.dim === right.dim &&
		left.italic === right.italic &&
		left.underline === right.underline
	)
}

/** Apply one SGR parameter list, returning the next style. */
function applySgr(style: AnsiStyle, params: readonly number[]): AnsiStyle {
	const next: AnsiStyle = { ...style }
	const codes = params.length === 0 ? [0] : params
	for (let index = 0; index < codes.length; index++) {
		const code = codes[index] ?? 0
		if (code === 0) {
			for (const key of Object.keys(next)) delete next[key as keyof AnsiStyle]
		} else if (code === 1) next.bold = true
		else if (code === 2) next.dim = true
		else if (code === 3) next.italic = true
		else if (code === 4) next.underline = true
		else if (code === 22) {
			delete next.bold
			delete next.dim
		} else if (code === 23) delete next.italic
		else if (code === 24) delete next.underline
		else if (code >= 30 && code <= 37) next.color = PALETTE[code - 30]
		else if (code >= 90 && code <= 97) next.color = PALETTE[code - 90]
		else if (code === 39) delete next.color
		else if (code === 38 || code === 48) {
			// Extended colour: consume its arguments so the following codes are
			// not mistaken for new SGR parameters. Only the first 16 foreground
			// colours map onto the theme palette.
			const mode = codes[index + 1]
			if (mode === 5) {
				const entry = codes[index + 2]
				if (code === 38 && entry !== undefined && entry >= 0 && entry < 16) {
					next.color = PALETTE[entry % 8]
				}
				index += 2
			} else if (mode === 2) {
				index += 4
			}
		}
	}
	return next
}

/** Read a CSI sequence starting after `ESC [`; returns the end index and final byte. */
function scanCsi(text: string, start: number): { end: number; final: string } | undefined {
	let index = start
	while (index < text.length) {
		const code = text.charCodeAt(index)
		if (code >= 0x40 && code <= 0x7e) return { end: index, final: text[index] ?? '' }
		index++
	}
	return undefined
}

/** Read an OSC/DCS string until BEL or ST; returns the index after it. */
function skipStringSequence(text: string, start: number): number {
	let index = start
	while (index < text.length) {
		if (text.charCodeAt(index) === 0x07) return index + 1
		if (text[index] === '\u001b' && text[index + 1] === '\\') return index + 2
		index++
	}
	return text.length
}

/** Split terminal output into text spans carrying the active SGR style. */
export function parseAnsi(input: string): AnsiSpan[] {
	const spans: AnsiSpan[] = []
	let style: AnsiStyle = {}
	let text = ''
	const flush = (): void => {
		if (text === '') return
		const last = spans[spans.length - 1]
		if (last !== undefined && sameStyle(last.style, style)) last.text += text
		else spans.push({ text, style: { ...style } })
		text = ''
	}

	let index = 0
	while (index < input.length) {
		const char = input[index] ?? ''
		if (char === '\u001b') {
			flush()
			const next = input[index + 1]
			if (next === '[') {
				const csi = scanCsi(input, index + 2)
				if (csi === undefined) return spans
				if (csi.final === 'm') {
					const raw = input.slice(index + 2, csi.end)
					const params = raw === '' ? [] : raw.split(';').map((part) => Number(part))
					style = applySgr(
						style,
						params.map((value) => (Number.isFinite(value) ? value : 0)),
					)
				}
				index = csi.end + 1
			} else if (next === ']') {
				index = skipStringSequence(input, index + 2)
			} else if (next === 'P' || next === 'X' || next === '^' || next === '_') {
				index = skipStringSequence(input, index + 2)
			} else {
				// Other escapes (character set, cursor keys) carry no visible text.
				const skip = next === '(' || next === ')' || next === '#' || next === '%' ? 3 : 2
				index = Math.min(input.length, index + skip)
			}
			continue
		}
		const code = char.charCodeAt(0)
		if (code < 0x20 && char !== '\n' && char !== '\t') {
			// Carriage returns and other terminal controls are not visible text.
			index++
			continue
		}
		text += char
		index++
	}
	flush()
	return spans
}
