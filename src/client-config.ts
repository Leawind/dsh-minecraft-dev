/**
 * Forge and NeoForge replace the initial screen with a "warning while loading mods"
 * screen when the loader found anything to complain about. That screen waits for a
 * click, so quick play never runs and the client sits there looking idle.
 *
 * Both loaders expose the same switch to skip it, each in its own client config:
 * Forge keeps `showLoadWarnings` under `[client]` in `forge-client.toml`, NeoForge
 * keeps it at the top level of `neoforge-client.toml`. The config is read at
 * startup, so it has to be written before the run — and only for the loader the
 * project actually uses, so the other file is never created.
 */

const CARRIAGE_RETURN = String.fromCharCode(13)
const NEWLINE = String.fromCharCode(10)

/** The game writes either line ending, so both are read the same way. */
function linesOf(text: string): string[] {
	return text.replaceAll(CARRIAGE_RETURN, '').split(NEWLINE)
}

/**
 * The accessibility onboarding prompt is shown before anything else, and in the
 * versions that build the initial screens as a chain it sits in front of quick
 * play: the client waits for a click that never comes. A run meant to reach a
 * world turns it off in the game options.
 */
export const ONBOARDING_KEY = 'onboardAccessibility'

export function withOnboardingOff(text: string): string {
	const lines = linesOf(text)
	const index = lines.findIndex((line) => line.startsWith(`${ONBOARDING_KEY}:`))
	const wanted = `${ONBOARDING_KEY}:false`
	if (index === -1) {
		while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
		lines.push(wanted, '')
		return lines.join(NEWLINE)
	}
	lines[index] = wanted
	return lines.join(NEWLINE)
}

/** True when the options still ask for that prompt. */
export function onboardingOn(text: string): boolean {
	for (const line of linesOf(text)) {
		if (line.startsWith(`${ONBOARDING_KEY}:`)) {
			return line.slice(ONBOARDING_KEY.length + 1).trim() !== 'false'
		}
	}
	return true
}

export type Loader = 'forge' | 'neoforge'

export const LOADER_CONFIG_FILES: Record<Loader, string> = {
	forge: 'forge-client.toml',
	neoforge: 'neoforge-client.toml',
}

const KEY = 'showLoadWarnings'

/**
 * Which loader a run belongs to, from what the workspace already shows: the task
 * path names the version directory (`:1.20.1-forge:runClient`), and a config file
 * left by an earlier run names the loader directly.
 */
export function loaderOf(task: string | undefined, present: readonly string[]): Loader | undefined {
	// The task path is about this run; a game directory shared with another loader's
	// run can hold both config files, so the files only speak when the task does not.
	const name = task?.split(':').find((part) => part !== '') ?? ''
	if (/neoforge/i.test(name)) return 'neoforge'
	if (/forge/i.test(name)) return 'forge'
	if (present.includes(LOADER_CONFIG_FILES.neoforge)) return 'neoforge'
	if (present.includes(LOADER_CONFIG_FILES.forge)) return 'forge'
	return undefined
}

/** Index of the `[client]` table header, or -1. */
function sectionIndex(lines: readonly string[]): number {
	return lines.findIndex((line) => /^\s*\[client\]\s*$/.test(line))
}

/**
 * A config file with load warnings switched off, keeping every other setting and
 * comment. An absent file becomes a minimal one: the loader fills in the rest.
 */
export function withLoadWarningsOff(text: string, loader: Loader): string {
	const lines = text.split(/\r?\n/)
	const assign = lines.findIndex((line) => new RegExp(`^\\s*${KEY}\\s*=`).test(line))
	const wanted = `${KEY} = false`

	// Forge only reads the key inside its `[client]` table, so a line at the top
	// level would be ignored there; NeoForge has no table at all.
	const start = loader === 'forge' ? sectionIndex(lines) : 0
	if (loader === 'forge' && start === -1) {
		// An empty file, or one without the table yet: append it.
		while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
		lines.push('[client]', wanted, '')
		return lines.join('\n')
	}
	const end = loader === 'forge' ? lines.findIndex((line, index) => index > start && /^\s*\[/.test(line)) : -1
	const inside = loader === 'forge' && end !== -1 ? end : lines.length

	if (assign !== -1 && assign > start && assign < inside) {
		lines[assign] = wanted
		return lines.join('\n')
	}
	// Insert after the table header (Forge) or at the very top (NeoForge).
	const at = loader === 'forge' ? start + 1 : 0
	lines.splice(at, 0, wanted)
	return lines.join('\n')
}

/** True when the config already keeps the warnings visible, which is the default. */
export function warningsVisible(text: string, loader: Loader): boolean {
	const lines = text.split(/\r?\n/)
	const start = loader === 'forge' ? sectionIndex(lines) : 0
	const end = loader === 'forge' ? lines.findIndex((line, index) => index > start && /^\s*\[/.test(line)) : -1
	const limit = loader === 'forge' && end !== -1 ? end : lines.length
	for (let index = Math.max(start, 0); index < limit; index += 1) {
		const match = new RegExp(`^\\s*${KEY}\\s*=\\s*(\\S+)`).exec(lines[index] ?? '')
		if (match !== null) return match[1]?.toLowerCase() !== 'false'
	}
	return true
}
