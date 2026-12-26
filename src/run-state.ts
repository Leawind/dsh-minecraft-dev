/**
 * Registry of started runs: what was launched, its log file, and the JDWP port
 * the class-redefinition tool should use. Live records are also written to the
 * plugin's data directory, so a reloaded host can take over processes it did
 * not start in this process. A record with a dead pid is dropped when the
 * registry is restored; a live one stays until it exits or is stopped.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** Which surface asked for a run; older records predate this field. */
export type RunOrigin = 'agent' | 'ui'

export interface RunRecord {
	runId: string
	configId: string
	workspace: string
	pid: number
	startedAt: string
	logPath: string
	/** the page or the `mc_run` tool requested this run */
	origin?: RunOrigin
	jdwpPort?: number
	classes: string[]
	/** client or dedicated server: decides how readiness is read */
	kind: 'client' | 'server'
	/** the multiplayer environment that owns this run, when any */
	environmentId?: string
	/** the player identity a client run joined with */
	identity?: string
	/** the environment server this client joined, for its login diagnostics */
	environmentServerRunId?: string
	/** the environment server's log size before this client started */
	environmentServerLogOffset?: number
	/** the game directory the run writes into, when it was resolved */
	gameDir?: string
	/** the inactive Windows desktop holding a run's window, when isolated */
	desktop?: string
	/** RCON endpoint of a server run, which is how commands reach it */
	rcon?: { port: number; password: string }
	/** the process's exit code once it is gone; null while it runs */
	exitCode?: number | null
}

const runs = new Map<string, RunRecord>()
let stateFile: string | null = null

/** Whether a pid still names a live process. */
export function isAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

/** Read one persisted record, rejecting malformed or incomplete entries. */
function recordOf(raw: unknown): RunRecord | undefined {
	if (raw === null || typeof raw !== 'object') return undefined
	const value = raw as Record<string, unknown>
	const runId = value.runId
	const configId = value.configId
	const workspace = value.workspace
	const pid = value.pid
	const startedAt = value.startedAt
	const logPath = value.logPath
	const kind = value.kind
	if (typeof runId !== 'string' || runId === '') return undefined
	if (typeof configId !== 'string' || configId === '') return undefined
	if (typeof workspace !== 'string' || workspace === '') return undefined
	if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return undefined
	if (typeof startedAt !== 'string' || startedAt === '') return undefined
	if (typeof logPath !== 'string' || logPath === '') return undefined
	if (kind !== 'client' && kind !== 'server') return undefined
	if (!Array.isArray(value.classes) || !value.classes.every((entry) => typeof entry === 'string')) return undefined

	const record: RunRecord = {
		runId,
		configId,
		workspace,
		pid,
		startedAt,
		logPath,
		classes: value.classes,
		kind,
	}
	if (value.origin === 'agent' || value.origin === 'ui') record.origin = value.origin
	if (typeof value.environmentId === 'string' && value.environmentId !== '') record.environmentId = value.environmentId
	if (typeof value.identity === 'string' && value.identity !== '') record.identity = value.identity
	if (typeof value.environmentServerRunId === 'string' && value.environmentServerRunId !== '') {
		record.environmentServerRunId = value.environmentServerRunId
	}
	if (
		typeof value.environmentServerLogOffset === 'number' &&
		Number.isInteger(value.environmentServerLogOffset) &&
		value.environmentServerLogOffset >= 0
	) {
		record.environmentServerLogOffset = value.environmentServerLogOffset
	}
	if (typeof value.jdwpPort === 'number' && Number.isInteger(value.jdwpPort) && value.jdwpPort > 0) {
		record.jdwpPort = value.jdwpPort
	}
	if (typeof value.gameDir === 'string' && value.gameDir !== '') record.gameDir = value.gameDir
	if (typeof value.desktop === 'string' && value.desktop !== '') record.desktop = value.desktop
	const rcon = value.rcon
	if (rcon !== null && typeof rcon === 'object') {
		const port = (rcon as { port?: unknown }).port
		const password = (rcon as { password?: unknown }).password
		if (typeof port === 'number' && Number.isInteger(port) && port > 0 && typeof password === 'string') {
			record.rcon = { port, password }
		}
	}
	return record
}

/** Write the still-live records so a reloaded host can find them again. */
function persistRuns(): void {
	if (stateFile === null) return
	const live = [...runs.values()].filter((record) => isAlive(record.pid))
	const payload = `${JSON.stringify({ version: 1, runs: live }, null, '\t')}\n`
	try {
		mkdirSync(path.dirname(stateFile), { recursive: true })
		writeFileSync(stateFile, payload, { encoding: 'utf8', mode: 0o600 })
	} catch {
		// The file is a best-effort handoff to the next host; management still
		// works for this process while the write is failing.
	}
}

/**
 * Restore the records of processes that are still alive and persist the pruned
 * result. Run once when the plugin starts, before tools or routes read runs.
 */
export function restoreRuns(file: string): void {
	stateFile = file
	let exists = true
	let raw: string | undefined
	try {
		raw = readFileSync(file, 'utf8')
	} catch {
		exists = false
	}
	let payload: unknown
	if (raw !== undefined) {
		try {
			payload = JSON.parse(raw) as unknown
		} catch {
			payload = undefined
		}
	}
	if (payload !== null && typeof payload === 'object') {
		const stored = (payload as { runs?: unknown }).runs
		if (Array.isArray(stored)) {
			for (const entry of stored) {
				const record = recordOf(entry)
				if (record !== undefined && isAlive(record.pid) && !runs.has(record.runId)) {
					runs.set(record.runId, record)
				}
			}
		}
	}
	for (const [runId, record] of runs) {
		if (!isAlive(record.pid)) runs.delete(runId)
	}
	if (exists || runs.size > 0) persistRuns()
}

export function addRun(record: RunRecord): void {
	runs.set(record.runId, record)
	persistRuns()
}

export function listRuns(): RunRecord[] {
	return [...runs.values()]
}

export function findRun(runId: string): RunRecord | undefined {
	return runs.get(runId)
}

/** Note how a run ended, so a status read can tell a clean exit from a crash. */
export function setExitCode(runId: string, code: number | null): void {
	const record = runs.get(runId)
	if (record !== undefined) record.exitCode = code
}

/** The most recent run of one config, which is what a follow-up tool call wants. */
export function latestRunOf(workspace: string, configId: string): RunRecord | undefined {
	const matches = [...runs.values()].filter((run) => run.workspace === workspace && run.configId === configId)
	return matches.at(-1)
}

/** Every run of one config, oldest first. */
export function runsOf(workspace: string, configId: string): RunRecord[] {
	return [...runs.values()].filter((run) => run.workspace === workspace && run.configId === configId)
}

/** The newest still-running run of one config, for a command that names only the config. */
export function activeRunOf(workspace: string, configId: string): RunRecord | undefined {
	const matches = runsOf(workspace, configId)
	for (let index = matches.length - 1; index >= 0; index -= 1) {
		const run = matches[index]
		if (run !== undefined && isAlive(run.pid)) return run
	}
	return undefined
}

/** Let a renamed configuration keep the runs started under its old id. */
export function renameConfigRuns(workspace: string, previousId: string, id: string): void {
	let changed = false
	for (const run of runs.values()) {
		if (run.workspace === workspace && run.configId === previousId) {
			run.configId = id
			changed = true
		}
	}
	if (changed) persistRuns()
}
