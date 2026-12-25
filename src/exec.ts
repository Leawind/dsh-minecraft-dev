/**
 * Facts and decisions behind `mc_run exec`: which game process a call means, the
 * port file an agent publishes, and the one-line protocol the two sides speak.
 * Pure functions only: the process, filesystem, and socket work lives in
 * `exec-service.ts`.
 */

export type Side = 'client' | 'server'

/** Bumped when a request or an answer stops meaning what the other side expects. */
export const PROTOCOL = 2

/** What one channel request asks the agent to do: run a snippet, or run a server command. */
export type ExecOp = 'run' | 'command'

/** Where a snippet runs: the game thread, or the channel's own request thread. */
export type ExecThread = 'game' | 'background'

/** Failure steps a call reports, in the order they can happen. */
export type ExecStage =
	'target' | 'agent' | 'attach' | 'channel' | 'server' | 'compile' | 'command' | 'exec' | 'timeout' | 'done'

/** A running JVM as `jcmd -l` reports it. */
export interface GameProcess {
	pid: number
	mainClass: string
}

/**
 * Pick the JVM a call means.
 *
 * `pid` never comes here: an explicit process is the caller's decision. Among
 * discovered game JVMs one is enough; several are only narrowable by the side the
 * caller named, because a client and a server of the same workspace both match.
 * Anything still ambiguous is an error, not a guess.
 */
export function pickGameProcess(candidates: readonly GameProcess[], kind?: Side): GameProcess {
	if (candidates.length === 1) return candidates[0] as GameProcess
	if (candidates.length === 0) {
		throw new Error(
			'no running Minecraft development JVM was found (jcmd sees only live JVMs): start the game first, or pass pid',
		)
	}
	const matching = candidates.filter((candidate) => matchesSide(candidate, kind))
	if (kind !== undefined && matching.length === 1) return matching[0] as GameProcess
	const listed = candidates.map((candidate) => `${candidate.pid} (${candidate.mainClass})`).join(', ')
	throw new Error(
		`${candidates.length} Minecraft JVMs are running and none is unambiguous: ${listed}. Pass pid to name one.`,
	)
}

/** Whether a process main class names the side asked for; without a side every process matches. */
export function matchesSide(process: GameProcess, side?: Side): boolean {
	if (side === undefined) return true
	return (side === 'server' ? /server/i : /client/i).test(process.mainClass)
}

/**
 * The side a game JVM is on, when its main class or launch line says so.
 *
 * A Fabric development launch uses one injector main class for both sides; its
 * `fabric.dli.env` property is the only side marker there. Other loaders put the
 * side in the main class, or at least print `nogui` for a dedicated server.
 */
export function sideOfProcess(process: GameProcess, commandLine = ''): Side | undefined {
	if (/server/i.test(process.mainClass)) return 'server'
	if (/client/i.test(process.mainClass)) return 'client'
	const fabric = /-Dfabric\.dli\.env=(client|server)\b/.exec(commandLine)?.[1]
	if (fabric === 'client' || fabric === 'server') return fabric
	const env = /-D(?:fabric|forge|neoforge)\.(?:side|env)=(client|server)\b/i.exec(commandLine)?.[1]?.toLowerCase()
	if (env === 'client' || env === 'server') return env
	return /\bnogui\b/.test(commandLine) ? 'server' : undefined
}

/** One request as the channel carries it. */
export interface ChannelRequest {
	token: string
	side: Side
	timeoutMs: number
	op: ExecOp
	/** where a snippet runs; a command always runs on the server thread */
	thread?: ExecThread
	/** how long the agent waits before it starts, in milliseconds */
	afterMs?: number
	/** the snippet body, or the command text */
	payload: string
}

/**
 * Whether a JVM's command line names this workspace.
 *
 * A development run is always launched from the project: its class path, its game
 * directory, or the build's own launch config carries the workspace path. That is
 * what tells two clients of two projects apart when discovery finds both.
 */
export function namesWorkspace(commandLine: string, workspace: string): boolean {
	const flat = (text: string) => text.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
	const wanted = flat(workspace)
	if (wanted === '') return false
	return flat(commandLine).includes(wanted)
}

/**
 * The request one connection carries: protocol, token, side, timeout, operation,
 * thread, wait, then the base64 payload.
 */
export function requestLineOf(request: ChannelRequest): string {
	const payload = Buffer.from(request.payload, 'utf8').toString('base64')
	return (
		[
			PROTOCOL,
			request.token,
			request.side,
			String(Math.round(request.timeoutMs)),
			request.op,
			request.thread ?? 'game',
			String(Math.max(0, Math.round(request.afterMs ?? 0))),
			payload,
		].join('\t') + '\n'
	)
}

/** What the agent answered: one JSON line. */
export interface AgentAnswer {
	ok: boolean
	stage: ExecStage
	result: string
	thread?: ExecThread
	/** whether the agent reached a game instance for that side */
	game?: boolean
	/** how long the agent actually waited before it started, in milliseconds */
	waited?: number
}

const ANSWER_STAGES: readonly ExecStage[] = ['done', 'compile', 'command', 'exec', 'timeout', 'channel', 'server']

export function parseAgentAnswer(line: string): AgentAnswer {
	let parsed: unknown
	try {
		parsed = JSON.parse(line)
	} catch {
		throw new Error(`the agent answered something that is not JSON: ${clip(line)}`)
	}
	if (parsed === null || typeof parsed !== 'object') throw new Error(`the agent answered ${clip(line)}`)
	const value = parsed as Record<string, unknown>
	if (typeof value.ok !== 'boolean') throw new Error('the agent answer has no ok')
	if (typeof value.result !== 'string') throw new Error('the agent answer has no result text')
	const stage = typeof value.stage === 'string' ? value.stage : 'exec'
	if (!ANSWER_STAGES.includes(stage as ExecStage)) throw new Error(`the agent answered an unknown stage: ${stage}`)
	const thread = value.thread === 'game' || value.thread === 'background' ? value.thread : undefined
	const game = typeof value.game === 'boolean' ? value.game : undefined
	const waited = typeof value.waited === 'number' && value.waited >= 0 ? value.waited : undefined
	return {
		ok: value.ok,
		stage: stage as ExecStage,
		result: value.result,
		...(thread === undefined ? {} : { thread }),
		...(game === undefined ? {} : { game }),
		...(waited === undefined ? {} : { waited }),
	}
}

/** The endpoint an agent publishes into `<dataDir>/exec/<pid>.port`. */
export interface PortFile {
	pid: number
	port: number
	token: string
	protocol: number
	hash: string
}

/**
 * Read the port file the agent wrote when it started.
 *
 * A file that names another process, another protocol, or another build of the
 * agent is reported as what it is: attaching again replaces the file, but a JVM
 * that already loaded an older agent keeps running it.
 */
export function parsePortFile(text: string, expected: { pid: number; hash: string }): PortFile {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		throw new Error(`the port file is not JSON: ${clip(text)}`)
	}
	if (parsed === null || typeof parsed !== 'object') throw new Error(`the port file is ${clip(text)}`)
	const value = parsed as Record<string, unknown>
	const pid = Number(value.pid)
	const port = Number(value.port)
	const token = typeof value.token === 'string' ? value.token : ''
	const protocol = Number(value.protocol)
	const hash = typeof value.hash === 'string' ? value.hash : ''
	if (!Number.isInteger(pid) || !Number.isInteger(port) || port <= 0 || token === '') {
		throw new Error(`the port file has no usable endpoint: ${clip(text)}`)
	}
	if (pid !== expected.pid) {
		throw new Error(`the port file belongs to pid ${pid}, not ${expected.pid}: the agent was not started in this JVM`)
	}
	if (protocol !== PROTOCOL) {
		throw new Error(
			`the agent in pid ${pid} speaks protocol ${protocol}, this plugin speaks ${PROTOCOL}: restart the game so it loads the current agent`,
		)
	}
	if (hash !== expected.hash) {
		throw new Error(
			`pid ${pid} runs an agent built from other sources (${hash.slice(0, 8) || 'unknown'}); a running JVM keeps the agent it already loaded, so restart the game to pick up this plugin version`,
		)
	}
	return { pid, port, token, protocol, hash }
}

/** A process failure with the step it belongs to. */
export class ExecFailure extends Error {
	readonly stage: ExecStage

	constructor(stage: ExecStage, message: string) {
		super(message)
		this.stage = stage
	}
}

/** The last `lines` non-empty lines of a tool's output. */
export function tailOf(text: string, lines = 12): string {
	return text
		.split(/\r?\n/)
		.filter((line) => line.trim() !== '')
		.slice(-lines)
		.join('\n')
}

function clip(text: string, length = 200): string {
	const flat = text.replace(/\s+/g, ' ').trim()
	return flat.length <= length ? flat : `${flat.slice(0, length)}…`
}
