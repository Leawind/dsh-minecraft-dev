/**
 * Where a run is, read from its log.
 *
 * A Minecraft process reports its progress in prose, so the phase is a fold over
 * the lines: every marker that matters for a client's lifetime in order, plus
 * the two ways it ends badly (a crash report, a failed launch). Server runs have
 * their own single marker. Nothing here touches the filesystem or a process.
 */

import { parseAnsi } from './ansi.ts'

/** How far a run got. Ordered: a later phase implies the earlier ones happened. */
export const PHASES = ['launching', 'window', 'title', 'loading-world', 'in-world'] as const

export type Phase = (typeof PHASES)[number]

/** Everything a status read says about where a run is. */
export interface Readiness {
	/** furthest phase the log shows; `undefined` when the process has said nothing yet */
	phase?: Phase
	/** the run ended in a crash report */
	crashed: boolean
	/** the crash report the game wrote, when the log names it */
	crashReport?: string
	/** `ERROR`-level lines, which is where a mod's own failures show up first */
	errorLines: number
	/** the last ERROR-level line, with terminal styling removed and bounded for display */
	lastError?: string
	/** why the run can no longer reach the requested phase without intervention */
	blocked?: string
	/** the markers that were found, in log order */
	markers: string[]
	/** server runs: the `Done (` line that means the world is up */
	serverReady: boolean
}

/** A log line that means the client put a window on screen and loaded its resources. */
const WINDOW = [
	// The logger prefix a shipped log and a Gradle dev log print before this line
	// differ, so the line itself is what is matched.
	/Backend library: LWJGL/,
	/Created: \d+x\d+x\d+ minecraft:textures\/atlas/,
	/Sound engine started/,
]

/** The title screen is up: the sound engine finished initializing. */
const TITLE = [/OpenAL initialized/, /Created: \d+x\d+x\d+ minecraft:textures\/atlas\/blocks\.png-atlas/]

/**
 * A world is being loaded: the integrated server starts, the spawn area is
 * prepared, or a server connection opens.
 *
 * Only the engine's own log lines are matched here. Progress reporting is a
 * translated chat component ("Preparing spawn area" reads 准备生成区域中 on a
 * Chinese client), while these are written by the code that runs the world, so
 * they read the same in every language.
 */
/**
 * The engine has a world connection: the integrated server is joined, or a
 * remote one is being dialed. `Changing view distance` belongs here rather than
 * to the join below, because the server sends it while the player is still being
 * placed; a run that ends there has not entered anything.
 */
const LOADING_WORLD = [
	/Starting integrated minecraft server version/,
	/Preparing start region for dimension/,
	/Connecting to /,
	/Changing view distance to /,
	/Time elapsed: \d+ ms/,
]

/**
 * The player is in the world.
 *
 * Only lines that mean a player entity exists count. `Loaded N advancements` is
 * not one of them: the client loads advancements before it starts the world, so
 * the same line appears on both sides of the join and a run that stopped loading
 * would be reported as arrived.
 */
const IN_WORLD = [/logged in with entity id \d+ at /, /joined the game/, /加入了游戏/]

/** The run died: the game wrote a crash report, or the JVM went down. */
const CRASH = [
	/---- Minecraft Crash Report ----/,
	/Game crashed!/,
	/A fatal error has been detected by the Java Runtime Environment/,
	/Minecraft has crashed!/,
]

/** Lines the game prints at `ERROR` severity. */
const ERROR_LINE = [/\/ERROR\]/, /^ERROR /, /Exception in thread "/, /^Caused by: /]

/**
 * The server's own "world is up" line.
 *
 * The wording is the server's; what precedes it is the logging setup's, and a
 * Gradle dev run prints a logger name where a shipped server prints a colon
 * (`[12:00:20] [Server thread/INFO]: Done (...)` against
 * `[12:00:20] [Server thread/INFO] (Minecraft) Done (...)`), so only the sentence
 * is matched.
 */
const SERVER_READY = /Done \([\d.]+s\)! For help, type/

/** Lines that name the crash report file the game just wrote. */
const CRASH_REPORT_PATH = [
	/This crash report has been saved to: (.+?)\s*$/,
	/crash report (?:is |has been )?saved (?:to|as) (?:file )?(.+?)\s*$/i,
	/(?:^|\s)([A-Za-z]:[\\/][^\s]*?crash-reports[\\/][^\s]+\.txt)/,
	/(?:^|\s)([./][^\s]*?crash-reports\/[^\s]+\.txt)/,
]

function firstMatch(line: string, patterns: readonly RegExp[]): boolean {
	return patterns.some((pattern) => pattern.test(line))
}

const DIAGNOSTIC_TEXT_LIMIT = 300

function cleanLine(line: string): string {
	return parseAnsi(line)
		.map((span) => span.text)
		.join('')
		.trim()
}

function clipped(line: string): string {
	return line.length > DIAGNOSTIC_TEXT_LIMIT ? `${line.slice(0, DIAGNOSTIC_TEXT_LIMIT - 1)}…` : line
}

/**
 * Read a whole log into a readiness report.
 *
 * The phase is the furthest marker seen rather than the last one, because a
 * client that opened a world and then crashed still loaded it; `crashed` carries
 * the ending separately.
 * @param log - the run's log text, whole or a generous tail.
 * @param kind - a dedicated server reports readiness differently from a client.
 */
export function readReadiness(log: string, kind: 'client' | 'server' = 'client'): Readiness {
	const lines = log.split(/\r?\n/)
	const readiness: Readiness = { crashed: false, errorLines: 0, markers: [], serverReady: false }
	let furthest = -1
	for (const line of lines) {
		if (line.length === 0) continue
		if (firstMatch(line, ERROR_LINE)) {
			readiness.errorLines += 1
			const clean = cleanLine(line)
			if (clean !== '') readiness.lastError = clipped(clean)
		}
		if (firstMatch(line, CRASH)) {
			readiness.crashed = true
			readiness.markers.push('crash')
		}
		for (const pattern of CRASH_REPORT_PATH) {
			const match = pattern.exec(line)
			if (match?.[1] !== undefined && readiness.crashReport === undefined) readiness.crashReport = match[1].trim()
		}
		if (kind === 'server') {
			if (SERVER_READY.test(line)) {
				readiness.serverReady = true
				readiness.markers.push('server-ready')
			}
			continue
		}
		const stages: Array<[Phase, readonly RegExp[]]> = [
			['window', WINDOW],
			['title', TITLE],
			['loading-world', LOADING_WORLD],
			['in-world', IN_WORLD],
		]
		for (const [phase, patterns] of stages) {
			const index = PHASES.indexOf(phase)
			if (index <= furthest) continue
			if (!firstMatch(line, patterns)) continue
			// An in-world line only counts after the world started loading: the same
			// words appear while the client is still at the title screen.
			if (phase === 'in-world' && furthest < PHASES.indexOf('loading-world')) continue
			furthest = index
			readiness.markers.push(phase)
		}
	}
	if (furthest >= 0) readiness.phase = PHASES[furthest]
	return readiness
}

/** What one run amounts to, following the same vocabulary as a test result. */
export type Outcome = 'running' | 'ready' | 'incomplete' | 'failed' | 'completed' | 'error'

/**
 * Turn a readiness report into an outcome.
 *
 * A crash is a failure; a run that has not got where the caller asked is
 * `incomplete`, never a pass — "not there yet" and "broken" are different
 * answers, and a caller that waits has to be able to tell them apart.
 * @param readiness - the report for the run.
 * @param alive - whether the process is still there.
 * @param wanted - the phase the caller waited for, when it waited for one.
 * @param exitCode - the process's exit code once it is gone.
 * @param kind - client or dedicated server.
 */
export function outcomeOf(
	readiness: Readiness,
	alive: boolean,
	wanted: Phase | undefined,
	exitCode: number | null,
	kind: 'client' | 'server' = 'client',
): Outcome {
	// A crash report can be written moments before the process leaves; it decides
	// the outcome either way.
	if (readiness.crashed) return 'failed'
	if (wanted !== undefined) {
		const wantedMet =
			kind === 'server'
				? readiness.serverReady
				: readiness.phase !== undefined && PHASES.indexOf(readiness.phase) >= PHASES.indexOf(wanted)
		if (wantedMet) return 'ready'
	}
	// A rejected connection cannot reach the requested phase even if the game
	// process is still alive on its error screen.
	if (readiness.blocked !== undefined) return 'failed'
	if (wanted !== undefined) return alive ? 'running' : 'incomplete'
	// Nothing was asked for, so being alive is "running": readiness is a phase the
	// caller names, not a property a live process has on its own.
	if (alive) return 'running'
	// A clean exit with nothing to wait for is a finished run, not a failure.
	return exitCode === 0 || exitCode === null ? 'completed' : 'failed'
}
