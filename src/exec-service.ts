/**
 * `mc_run exec` and `mc_run cmd` end to end: the JVM to attach to, the agent jar,
 * the attach helper, and the control channel.
 *
 * Everything that touches a process, the filesystem, or a socket lives here; the
 * decisions are in `exec.ts` and the agent build in `agent.ts`. Every failure
 * names the step it happened in, so a caller can tell "the game is not running"
 * from "the snippet did not compile" or "the server rejected the command".
 */

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { promisify } from 'node:util'
import { agentOptions, ensureAgent, execDir as agentExecDir, type AgentBuild } from './agent.ts'
import {
	ExecFailure,
	parseAgentAnswer,
	parsePortFile,
	requestLineOf,
	tailOf,
	type ExecOp,
	type ExecStage,
	type ExecThread,
	type GameProcess,
	type PortFile,
	type Side,
} from './exec.ts'
import { findGameProcess } from './game-target.ts'
import { resolveJava } from './jvm.ts'
import { dataDir as pluginDataDir } from './runs.ts'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number; maxBuffer?: number; windowsHide?: boolean; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>

const TOOL_TIMEOUT_MS = 90_000
const MAX_BUFFER = 4 << 20
/** The agent compiles the snippet before it runs it; the socket must outlive the run timeout. */
const CHANNEL_GRACE_MS = 60_000
const PORT_FILE_RETRIES = 10
const PORT_FILE_DELAY_MS = 100
/** A wait before submitting is for skipping a transition, not for parking a call. */
const MAX_AFTER_MS = 600_000

/** What one exec call asks for. The run is already resolved: this layer sees pids and sides. */
export interface ExecRequest {
	workspace: string
	/** a process named by the caller, or the run whose game JVM is wanted */
	target: { pid?: number; kind?: Side; jdwpPort?: number }
	code: string
	/** snippet deadline in seconds */
	timeoutSeconds: number
	/** where the snippet runs; `game` is the default and needs a game instance */
	thread?: ExecThread
	/** wait this long before the request is submitted, in milliseconds */
	afterMs?: number
	java?: string
	signal?: AbortSignal
	/** a command belongs to the run named, so discovery is narrowed to its workspace */
	ownWorkspace?: boolean
	/** override of the plugin data directory, which tests and embedders may supply */
	dataDir?: string
}

/** What one call reports. `ok` is false for every failure step, which `stage` names. */
export interface ExecOutcome {
	attachedPid: number
	side: Side
	ok: boolean
	stage: ExecStage
	result: string
	thread?: ExecThread
	/** whether the agent reached a game instance for that side */
	hasGame?: boolean
	/** the wait this call asked for */
	afterMs?: number
	/** the wait the agent actually did */
	waitedMs?: number
	agentJar?: string
	agentBuilt?: boolean
	/** the tail of the agent build, when this call built it */
	buildOutput?: string
}

/** What one command call asks for. It reaches the server side of the target JVM. */
export interface CommandRequest {
	workspace: string
	target: { pid?: number; kind?: Side; jdwpPort?: number }
	command: string
	/** command deadline in seconds */
	timeoutSeconds: number
	java?: string
	signal?: AbortSignal
	dataDir?: string
}

/** What one command call reports, on the same failure stages as exec. */
export interface CommandOutcome {
	attachedPid: number
	ok: boolean
	stage: ExecStage
	result: string
	agentJar?: string
	agentBuilt?: boolean
	buildOutput?: string
}

/** Run one snippet inside the running game JVM. Argument errors throw; everything else reports. */
export async function execInGame(request: ExecRequest): Promise<ExecOutcome> {
	const code = request.code.trim()
	if (code === '') throw new Error('code is required: pass the Java statements to run inside the game')
	const side = request.target.kind ?? 'client'
	const thread = request.thread ?? 'game'
	const afterMs = afterOf(request.afterMs)
	const answer = await exchange(request, { op: 'run', payload: code, side, thread, afterMs })
	return {
		attachedPid: answer.pid,
		side: answer.side,
		ok: answer.ok,
		stage: answer.stage,
		result: answer.result,
		...(answer.thread === undefined ? {} : { thread: answer.thread }),
		...(answer.hasGame === undefined ? {} : { hasGame: answer.hasGame }),
		...(afterMs > 0 ? { afterMs } : {}),
		...(answer.waitedMs === undefined ? {} : { waitedMs: answer.waitedMs }),
		...(answer.agentJar === undefined ? {} : { agentJar: answer.agentJar }),
		...(answer.agentBuilt === undefined ? {} : { agentBuilt: answer.agentBuilt }),
		...(answer.buildOutput === undefined ? {} : { buildOutput: answer.buildOutput }),
	}
}

/**
 * Run one server command inside the running game JVM.
 *
 * The command goes to the target's own server side: on a client that is the
 * integrated server, on a dedicated server the server itself. The agent submits
 * it to the server thread and waits there, so no RCON endpoint is needed.
 */
export async function commandInGame(request: CommandRequest): Promise<CommandOutcome> {
	const command = request.command.trim()
	if (command === '') throw new Error('command is required: pass the server command to run')
	const answer = await exchange({ ...request, ownWorkspace: true }, { op: 'command', payload: command, side: 'server' })
	return {
		attachedPid: answer.pid,
		ok: answer.ok,
		stage: answer.stage,
		result: answer.result,
		...(answer.agentJar === undefined ? {} : { agentJar: answer.agentJar }),
		...(answer.agentBuilt === undefined ? {} : { agentBuilt: answer.agentBuilt }),
		...(answer.buildOutput === undefined ? {} : { buildOutput: answer.buildOutput }),
	}
}

/** What a call targets, and the transport it goes over. */
interface ExchangeBase {
	workspace: string
	/** a run-targeted call must stay on that run's workspace, never another project's */
	ownWorkspace?: boolean
	target: { pid?: number; kind?: Side; jdwpPort?: number }
	timeoutSeconds: number
	java?: string
	signal?: AbortSignal
	dataDir?: string
}

interface ExchangeAsk {
	op: ExecOp
	payload: string
	side: Side
	thread?: ExecThread
	afterMs?: number
}

interface Answer {
	pid: number
	side: Side
	ok: boolean
	stage: ExecStage
	result: string
	thread?: ExecThread
	hasGame?: boolean
	waitedMs?: number
	agentJar?: string
	agentBuilt?: boolean
	buildOutput?: string
}

/** Attach, ask, and report — the one path both operations take. */
async function exchange(base: ExchangeBase, ask: ExchangeAsk): Promise<Answer> {
	const java = resolveJava(base.java)
	const dataDir = base.dataDir ?? pluginDataDir()

	let resolved: GameProcess
	try {
		resolved = await resolveProcess(java, base.target, base.workspace, base.ownWorkspace === true, base.signal)
	} catch (error) {
		return failure(0, ask.side, 'target', messageOf(error))
	}
	const pid = resolved.pid

	let build: AgentBuild
	try {
		build = await ensureAgent(dataDir, java, base.signal)
	} catch (error) {
		return failure(pid, ask.side, 'agent', messageOf(error))
	}

	try {
		const options = agentOptions(agentExecDir(dataDir), build.fingerprint)
		await attach(java, pid, build.jar, options, base.signal).catch((error: unknown) => {
			throw new ExecFailure(
				'attach',
				[
					`attach to pid ${pid}${resolved.mainClass ? ` (${resolved.mainClass})` : ''} failed: ${messageOf(error)}`,
					'jcmd must see the JVM, both processes must run as the same user, and the JVM must not run with -XX:+DisableAttachMechanism.',
				].join('\n'),
			)
		})
		const portFile = await readPortFile(dataDir, pid, build.fingerprint)
		const timeoutMs = base.timeoutSeconds * 1000
		const answer = await requestOnce(
			portFile.port,
			requestLineOf({
				token: portFile.token,
				side: ask.side,
				timeoutMs,
				op: ask.op,
				...(ask.thread === undefined ? {} : { thread: ask.thread }),
				...(ask.afterMs === undefined ? {} : { afterMs: ask.afterMs }),
				payload: ask.payload,
			}),
			timeoutMs + CHANNEL_GRACE_MS + (ask.afterMs ?? 0),
			base.signal,
		)
		const parsed = parseAgentAnswer(answer)
		return {
			pid,
			side: ask.side,
			ok: parsed.ok,
			stage: parsed.stage,
			result: parsed.result,
			...(parsed.thread === undefined ? {} : { thread: parsed.thread }),
			...(parsed.game === undefined ? {} : { hasGame: parsed.game }),
			...(parsed.waited === undefined ? {} : { waitedMs: parsed.waited }),
			agentJar: build.jar,
			agentBuilt: build.built,
			...(build.output === undefined ? {} : { buildOutput: build.output }),
		}
	} catch (error) {
		const stage: ExecStage = error instanceof ExecFailure ? error.stage : 'channel'
		return failure(pid, ask.side, stage, messageOf(error))
	}
}

/** The wait a caller asked for, clamped to something a call can afford. */
function afterOf(afterMs: number | undefined): number {
	if (afterMs === undefined || !Number.isFinite(afterMs)) return 0
	return Math.min(Math.max(Math.round(afterMs), 0), MAX_AFTER_MS)
}

/**
 * The JVM this call means. The process access and disambiguation live in
 * game-target.ts, shared with mc_hotswap; a run is addressed by its JDWP port
 * because the run record's pid is the Gradle wrapper, not the game JVM.
 */
async function resolveProcess(
	java: string,
	target: { pid?: number; kind?: Side; jdwpPort?: number },
	workspace: string,
	ownWorkspace: boolean,
	signal?: AbortSignal,
): Promise<GameProcess> {
	const resolved = await findGameProcess(
		java,
		{
			...(target.pid === undefined ? {} : { pid: target.pid }),
			...(target.jdwpPort === undefined ? {} : { jdwpPort: target.jdwpPort }),
			...(target.kind === undefined ? {} : { kind: target.kind }),
			workspace,
			ownWorkspace,
		},
		signal,
	)
	return { pid: resolved.pid, mainClass: resolved.mainClass }
}

function failure(pid: number, side: Side, stage: ExecStage, result: string): Answer {
	return { pid, side, ok: false, stage, result }
}

/**
 * Load the agent into the target JVM.
 *
 * The helper is a plain JDK program that calls the Attach API; no JDWP and no
 * cooperation from the game are involved.
 */
async function attach(java: string, pid: number, jar: string, options: string, signal?: AbortSignal): Promise<void> {
	try {
		await execFileAsync(java, ['-cp', jar, 'Attach', String(pid), jar, options], {
			timeout: TOOL_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
			windowsHide: true,
			...(signal ? { signal } : {}),
		})
	} catch (error) {
		if (signal?.aborted) throw error
		const reported = error as { stdout?: string; stderr?: string; message?: string }
		const output = tailOf(`${reported.stdout ?? ''}\n${reported.stderr ?? reported.message ?? ''}`)
		throw new Error(output === '' ? messageOf(error) : output)
	}
}

/** The endpoint the just-attached agent wrote, read past a filesystem that may lag a moment. */
async function readPortFile(dataDir: string, pid: number, hash: string): Promise<PortFile> {
	const file = path.join(agentExecDir(dataDir), `${pid}.port`)
	let last: unknown
	for (let attempt = 0; attempt < PORT_FILE_RETRIES; attempt += 1) {
		let text: string | undefined
		try {
			text = await readFile(file, 'utf8')
		} catch (error) {
			last = error
			await new Promise((resolve) => setTimeout(resolve, PORT_FILE_DELAY_MS))
			continue
		}
		return parsePortFile(text, { pid, hash })
	}
	throw new ExecFailure('channel', `the agent wrote no port file at ${file}: ${messageOf(last)}`)
}

/** One request over loopback TCP: connect, write one line, read one line, close. */
function requestOnce(port: number, line: string, deadlineMs: number, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = net.createConnection({ host: '127.0.0.1', port })
		let buffer = ''
		let settled = false
		const finish = (error?: Error, text?: string) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			signal?.removeEventListener('abort', onAbort)
			socket.destroy()
			if (error) reject(error)
			else resolve(text ?? '')
		}
		const onAbort = () => finish(new Error('the call was cancelled'))
		const timer = setTimeout(
			() => finish(new Error(`no answer within ${Math.round(deadlineMs / 1000)}s`)),
			Math.max(deadlineMs, 1_000),
		)
		socket.setEncoding('utf8')
		socket.on('connect', () => socket.write(line))
		socket.on('data', (chunk: string) => {
			buffer += chunk
			const end = buffer.indexOf('\n')
			if (end >= 0) finish(undefined, buffer.slice(0, end))
		})
		socket.on('error', (error) => finish(error))
		socket.on('close', () => finish(new Error('the channel closed before it answered')))
		if (signal?.aborted) onAbort()
		else signal?.addEventListener('abort', onAbort, { once: true })
	})
}

function messageOf(error: unknown): string {
	if (error instanceof Error) return error.message
	return String(error)
}
