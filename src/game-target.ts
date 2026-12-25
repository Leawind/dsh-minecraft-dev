/**
 * Choosing the game JVM one tool call means: an explicit pid, a JDWP port, or
 * discovery among the running game processes. `mc_run exec` and `mc_hotswap`
 * share these rules so a run is never attached to the wrong JVM.
 */

import { namesWorkspace, pickGameProcess, sideOfProcess, type GameProcess, type Side } from './exec.ts'
import { isGameMainClass, parseJcmdList, parseJdwpPort } from './hotswap.ts'
import { commandLine, listProcesses, listeningPid } from './jvm.ts'
import { isAlive } from './run-state.ts'

export interface TargetQuery {
	/** an explicit process; the caller has chosen it */
	pid?: number
	/** a JDWP listener, usually the port recorded for a run */
	jdwpPort?: number
	/** narrows discovered game JVMs to one side */
	kind?: Side
	/** exact main class, when several runs are alive */
	mainClass?: string
	/** used to disambiguate game JVMs started from different checkouts */
	workspace?: string
	/** a call that belongs to a run may not fall back to another workspace's game */
	ownWorkspace?: boolean
}

export interface ResolvedProcess extends GameProcess {
	commandLine?: string
}

/**
 * Resolve one process to act on. A recorded run is addressed by its JDWP port:
 * the plugin's own run pid is a Gradle wrapper, not the game JVM.
 */
export async function findGameProcess(
	java: string,
	query: TargetQuery,
	signal?: AbortSignal,
): Promise<ResolvedProcess> {
	if (query.pid !== undefined) {
		if (!isAlive(query.pid)) throw new Error(`pid ${query.pid} is not a live process`)
		return { pid: query.pid, mainClass: '' }
	}

	if (query.jdwpPort !== undefined) {
		const port = query.jdwpPort
		const listener = await listeningPid(port, signal)
		if (listener !== undefined) {
			if (isAlive(listener)) return { pid: listener, mainClass: '' }
			throw new Error(`JDWP port ${port} is still bound by exited pid ${listener}`)
		}
		// Some systems have no netstat/ss/lsof available to us. Match the port
		// against each JVM's command line as a fallback, never as a guess.
		const listed = parseJcmdList(await listProcesses(java, signal))
		const candidates = listed.filter((process) => isGameMainClass(process.mainClass, query.mainClass ?? ''))
		for (const candidate of candidates) {
			const line = await commandLine(candidate.pid, java, signal).catch(() => '')
			if (parseJdwpPort(line) === port) return { ...candidate, commandLine: line }
		}
		throw new Error(
			`no game JVM is listening on JDWP port ${port}: it may still be starting or may have exited. Wait for the game, or pass pid to name a JVM explicitly.`,
		)
	}

	const listed = parseJcmdList(await listProcesses(java, signal))
	const candidates = listed.filter((process) => isGameMainClass(process.mainClass, query.mainClass ?? ''))
	if (query.ownWorkspace) {
		if (query.workspace === undefined || query.workspace === '') {
			throw new Error('workspace is required to select the game JVM of a run')
		}
		const own = await ownWorkspaceFor(java, candidates, query.workspace, query.kind, signal)
		if (own.only !== undefined) return own.only
		const found = own.matches.length
		const running =
			candidates.length === 0
				? 'no Minecraft JVM is running'
				: found === 0
					? `${candidates.length} Minecraft JVM(s) are running and none was launched from ${query.workspace}`
					: `${found} game JVMs launched from ${query.workspace} are running`
		const details = candidateDetails(
			own.matches.length > 0 ? own.matches : await withCommandLines(candidates, java, signal),
		)
		throw new Error(
			`${running}${details === '' ? '' : `\nCandidates:\n${details}`}\nPass pid to name a JVM, or stop the extra run.`,
		)
	}

	try {
		return pickGameProcess(candidates, query.kind)
	} catch (ambiguous) {
		// Several game JVMs of different projects: the one launched from this
		// workspace is the one this call means, and only that one is used.
		if (query.workspace === undefined || query.workspace === '') {
			const details = candidateDetails(await withCommandLines(candidates, java, signal))
			throw new Error(`${messageOf(ambiguous)}${details === '' ? '' : `\nCandidates:\n${details}`}`)
		}
		const own = await ownWorkspaceFor(java, candidates, query.workspace, query.kind, signal)
		if (own.only !== undefined) return own.only
		const details = candidateDetails(
			own.matches.length > 0 ? own.matches : await withCommandLines(candidates, java, signal),
		)
		throw new Error(`${messageOf(ambiguous)}${details === '' ? '' : `\nCandidates:\n${details}`}`)
	}
}

interface Candidate extends GameProcess {
	commandLine: string
}

/**
 * The one candidate whose JVM command line names this workspace, if exactly one does.
 *
 * The command line is read only when process names alone are not enough: a
 * development run carries its project path in its class path or launch config.
 */
async function ownWorkspaceFor(
	java: string,
	candidates: readonly GameProcess[],
	workspace: string,
	kind: Side | undefined,
	signal?: AbortSignal,
): Promise<{ only?: GameProcess; matches: Candidate[] }> {
	const matches: Candidate[] = []
	for (const candidate of candidates) {
		const line = await commandLine(candidate.pid, java, signal).catch(() => '')
		if (namesWorkspace(line, workspace)) matches.push({ ...candidate, commandLine: line })
	}
	// A development run is launched by an injector whose main class names neither
	// side, so the side is only a preference: without a match, the workspace decides.
	const bySide = matches.filter(
		(candidate) => kind === undefined || sideOfProcess(candidate, candidate.commandLine) === kind,
	)
	const pool = bySide.length > 0 ? bySide : matches
	return { ...(pool.length === 1 ? { only: pool[0] } : {}), matches: pool }
}

async function withCommandLines(
	candidates: readonly GameProcess[],
	java: string,
	signal?: AbortSignal,
): Promise<Candidate[]> {
	return Promise.all(
		candidates.map(async (candidate) => ({
			...candidate,
			commandLine: await commandLine(candidate.pid, java, signal).catch(() => ''),
		})),
	)
}

/** Candidate details for a target failure: pid, side when the command line says it, and a clipped command. */
function candidateDetails(candidates: readonly Candidate[]): string {
	const lines = candidates.slice(0, 6).map((candidate) => {
		const side = sideOfProcess(candidate, candidate.commandLine)
		const jdwpPort = parseJdwpPort(candidate.commandLine)
		const tags = [side ?? 'side unknown', ...(jdwpPort === undefined ? [] : [`JDWP ${jdwpPort}`])]
		const command = candidate.commandLine.replace(/\s+/g, ' ').trim()
		const clipped = command.slice(0, 240) + (command.length > 240 ? '…' : '')
		return `  pid ${candidate.pid} · ${tags.join(' · ')} · ${candidate.mainClass}${clipped === '' ? '' : `\n    ${clipped}`}`
	})
	if (candidates.length > 6) lines.push(`  … ${candidates.length - 6} more`)
	return lines.join('\n')
}

function messageOf(error: unknown): string {
	if (error instanceof Error) return error.message
	return String(error)
}
