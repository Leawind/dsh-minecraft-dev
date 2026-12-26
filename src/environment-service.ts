/**
 * The lifecycle of a multiplayer test environment: its long-lived server and
 * the clients that join and leave while it runs. A client is an ordinary run
 * carrying an environment id and a persistent player identity.
 */

import { stat } from 'node:fs/promises'
import {
	normalizePlayerName,
	parseServerAddress,
	readEnvironment,
	readEnvironments,
	readPlayers,
	rememberPlayer,
	type RunEnvironment,
} from './environments.ts'
import { activeRunOf, isAlive, listRuns, findRun } from './run-state.ts'
import { findConfig, runStateOf, runView, startConfig, stopConfig, waitForPhase, type RunView } from './run-service.ts'
import { configKind } from './runs.ts'
import type { RunOrigin, RunRecord } from './run-state.ts'

/** One player identity in an environment and its newest client run, if any. */
export interface EnvironmentClientView {
	identity: string
	run?: RunView
}

/** An environment as the page and status reads need it. */
export interface EnvironmentView {
	id: string
	description?: string
	serverConfig?: string
	clientConfig?: string
	address?: string
	server?: RunView
	clients: EnvironmentClientView[]
}

function runsOfEnvironment(workspace: string, environmentId: string) {
	return listRuns().filter((record) => record.workspace === workspace && record.environmentId === environmentId)
}

function latestRun(runs: readonly ReturnType<typeof listRuns>[number][]): RunView | undefined {
	const chosen = [...runs].reverse().find((record) => isAlive(record.pid)) ?? runs.at(-1)
	return chosen === undefined ? undefined : runView(chosen)
}

/** Put the environment together from its definition, roster and current runs. */
export async function environmentView(workspace: string, environment: RunEnvironment): Promise<EnvironmentView> {
	const runs = runsOfEnvironment(workspace, environment.id)
	const server = latestRun(runs.filter((record) => record.kind === 'server'))
	const clients = runs.filter((record) => record.kind === 'client')
	const identities = [...(await readPlayers(workspace, environment.id))]
	for (const record of clients) {
		if (record.identity !== undefined && !identities.includes(record.identity)) identities.push(record.identity)
	}
	return {
		id: environment.id,
		...(environment.description === undefined ? {} : { description: environment.description }),
		...(environment.server === undefined ? {} : { serverConfig: environment.server }),
		...(environment.client === undefined ? {} : { clientConfig: environment.client }),
		...(environment.address === undefined ? {} : { address: environment.address }),
		...(server === undefined ? {} : { server }),
		clients: identities.map((identity) => {
			const run = latestRun(clients.filter((record) => record.identity === identity))
			return { identity, ...(run === undefined ? {} : { run }) }
		}),
	}
}

/** Every environment in one workspace, with its current server and clients. */
export async function environmentViews(workspace: string): Promise<EnvironmentView[]> {
	const environments = await readEnvironments(workspace)
	return Promise.all(environments.map((environment) => environmentView(workspace, environment)))
}

async function environmentByI(workspace: string, id: string): Promise<RunEnvironment> {
	const environment = await readEnvironment(workspace, id)
	if (environment === undefined) throw new Error(`no environment with id "${id}" in ${workspace}`)
	return environment
}

/**
 * Server starts and identity joins are single-flight per environment. A tool
 * and the page can race the same click; one of them must not spawn a duplicate
 * server, and one identity must never get two live clients.
 */
const pendingServers = new Map<string, Promise<{ server?: RunView; started: boolean }>>()
const pendingJoins = new Map<string, { promise: Promise<{ run: RunView; existing: boolean }>; waiting: boolean }>()

function pendingKey(...parts: string[]): string {
	return parts.join('\u0000')
}

/**
 * Make sure an environment's server is running, starting it when needed.
 *
 * A server config that is already running outside this environment is refused:
 * adopting it would make its port, debug channel and shutdown ambiguous.
 */
export async function ensureEnvironmentServer(
	workspace: string,
	environment: RunEnvironment,
	origin: RunOrigin,
): Promise<{ server?: RunView; started: boolean }> {
	const key = pendingKey(workspace, environment.id, 'server')
	const pending = pendingServers.get(key)
	if (pending !== undefined) return pending
	const promise = startEnvironmentServerNow(workspace, environment, origin)
	pendingServers.set(key, promise)
	try {
		return await promise
	} finally {
		if (pendingServers.get(key) === promise) pendingServers.delete(key)
	}
}

async function startEnvironmentServerNow(
	workspace: string,
	environment: RunEnvironment,
	origin: RunOrigin,
): Promise<{ server?: RunView; started: boolean }> {
	const live = [...runsOfEnvironment(workspace, environment.id)]
		.reverse()
		.find((record) => record.kind === 'server' && isAlive(record.pid))
	if (live !== undefined) return { server: runView(live), started: false }
	if (environment.server === undefined) return { started: false }

	const config = await findConfig(workspace, environment.server)
	if (config === undefined)
		throw new Error(`environment "${environment.id}" names missing server config "${environment.server}"`)
	if (configKind(config) !== 'server') {
		throw new Error(
			`environment "${environment.id}" names "${environment.server}" as server, but it is not a server config`,
		)
	}
	const active = activeRunOf(workspace, environment.server)
	if (active !== undefined && isAlive(active.pid)) {
		throw new Error(
			`server config "${environment.server}" is already running as ${active.runId} outside environment "${environment.id}"; stop that run first`,
		)
	}
	const address = environment.address === undefined ? undefined : parseServerAddress(environment.address)
	const server = await startConfig(workspace, environment.server, origin, {
		environmentId: environment.id,
		...(address === undefined ? {} : { serverPort: address.port }),
	})
	return { server, started: true }
}

/** Wait until a dedicated server reports a ready world, or fail with the reason. */
async function waitForServerReady(server: RunView, timeoutMs: number): Promise<void> {
	const record = findRun(server.runId)
	if (record === undefined) throw new Error(`server run ${server.runId} disappeared before it became ready`)
	const state = await waitForPhase(record, 'in-world', timeoutMs)
	if (state.readiness.serverReady) return
	const details = state.readiness.crashed
		? `crashed${state.readiness.crashReport === undefined ? '' : ` (${state.readiness.crashReport})`}`
		: !isAlive(record.pid)
			? 'exited'
			: `did not become ready within ${Math.round(timeoutMs / 1000)}s`
	throw new Error(`server run ${server.runId} ${details}; the client was not started`)
}

/**
 * Join one client with a stable player identity. The environment must already
 * have, or be able to start, its server; the call waits for that server before
 * launching the client. Repeating it while that identity is online returns the
 * existing client instead of opening a second login.
 */
export async function joinEnvironment(
	workspace: string,
	environmentId: string,
	identityInput: string,
	origin: RunOrigin,
	timeoutMs = 240_000,
): Promise<{ run: RunView; existing: boolean }> {
	return joinEnvironmentByMode(workspace, environmentId, identityInput, origin, 'wait', timeoutMs)
}

/**
 * Join only when the environment's live server is already ready. This never
 * starts or waits for the server: the caller watches the ready phase first, so
 * an agent's launch call cannot sit on a slow server startup.
 */
export async function joinEnvironmentReady(
	workspace: string,
	environmentId: string,
	identityInput: string,
	origin: RunOrigin,
): Promise<{ run: RunView; existing: boolean }> {
	return joinEnvironmentByMode(workspace, environmentId, identityInput, origin, 'ready', 0)
}

async function joinEnvironmentByMode(
	workspace: string,
	environmentId: string,
	identityInput: string,
	origin: RunOrigin,
	mode: 'wait' | 'ready',
	timeoutMs: number,
): Promise<{ run: RunView; existing: boolean }> {
	const environment = await environmentByI(workspace, environmentId)
	if (environment.client === undefined) throw new Error(`environment "${environment.id}" has no client config`)
	if (environment.address === undefined) throw new Error(`environment "${environment.id}" has no server address`)
	const identity = normalizePlayerName(identityInput)
	if (identity === undefined)
		throw new Error(`invalid player identity "${identityInput}": use 1-16 letters, digits or "_"`)
	const key = pendingKey(workspace, environment.id, 'client', identity)
	const pending = pendingJoins.get(key)
	if (pending !== undefined) {
		if (mode === 'ready' && pending.waiting) {
			throw new Error(
				`identity "${identity}" already has a join waiting for the environment server; retry when that join finishes`,
			)
		}
		return pending.promise
	}
	const promise = joinEnvironmentNow(
		workspace,
		environment,
		environment.client,
		environment.address,
		identity,
		origin,
		mode,
		timeoutMs,
	)
	const record = { promise, waiting: mode === 'wait' }
	pendingJoins.set(key, record)
	try {
		return await promise
	} finally {
		if (pendingJoins.get(key) === record) pendingJoins.delete(key)
	}
}

/** A ready server the client may connect to now; never start or wait for one. */
async function requireReadyServer(workspace: string, environment: RunEnvironment): Promise<RunRecord> {
	if (environment.server === undefined) throw new Error(`environment "${environment.id}" has no server`)
	const live = [...runsOfEnvironment(workspace, environment.id)]
		.reverse()
		.find((record) => record.kind === 'server' && isAlive(record.pid))
	if (live === undefined) {
		throw new Error(
			`environment "${environment.id}" has no running server; start it and watch its ready phase before joining`,
		)
	}
	const state = await runStateOf(live)
	if (!state.readiness.serverReady) {
		throw new Error(
			`environment "${environment.id}" server ${live.runId} is not ready; watch its ready phase before joining`,
		)
	}
	return live
}

/** Mark where the server log stood before a client started, for login diagnostics. */
async function serverTraceOf(record: RunRecord): Promise<{ runId: string; logOffset: number } | undefined> {
	try {
		return { runId: record.runId, logOffset: (await stat(record.logPath)).size }
	} catch {
		return undefined
	}
}

async function joinEnvironmentNow(
	workspace: string,
	environment: RunEnvironment,
	clientId: string,
	address: string,
	identity: string,
	origin: RunOrigin,
	mode: 'wait' | 'ready',
	timeoutMs: number,
): Promise<{ run: RunView; existing: boolean }> {
	const clientConfig = await findConfig(workspace, clientId)
	if (clientConfig === undefined) {
		throw new Error(`environment "${environment.id}" names missing client config "${clientId}"`)
	}
	if (configKind(clientConfig) !== 'client') {
		throw new Error(`environment "${environment.id}" names "${clientId}" as client, but it is not a client config`)
	}

	const live = runsOfEnvironment(workspace, environment.id)
		.filter((record) => record.kind === 'client' && record.identity === identity && isAlive(record.pid))
		.at(-1)
	if (live !== undefined) return { run: runView(live), existing: true }

	let server: RunRecord | undefined
	if (mode === 'ready') {
		server = await requireReadyServer(workspace, environment)
	} else {
		const ensured = await ensureEnvironmentServer(workspace, environment, origin)
		if (ensured.server !== undefined) {
			await waitForServerReady(ensured.server, timeoutMs)
			server = findRun(ensured.server.runId)
		}
	}
	const environmentServer = server === undefined ? undefined : await serverTraceOf(server)
	await rememberPlayer(workspace, environment.id, identity)
	const run = await startConfig(workspace, clientId, origin, {
		environmentId: environment.id,
		identity,
		// The environment owns the connection target; a stored quick-play target
		// belongs to the single-process recipe and must not steer this client.
		quickPlay: { multiplayer: address, via: 'init-script' },
		...(environmentServer === undefined ? {} : { environmentServer }),
	})
	return { run, existing: false }
}

/**
 * Stop one identity's client, or every live member of an environment. An
 * environment's data and roster remain available for later joins.
 */
export async function stopEnvironment(
	workspace: string,
	environmentId: string,
	identityInput?: string,
): Promise<{ stopped: RunView[] }> {
	const environment = await environmentByI(workspace, environmentId)
	const runs = runsOfEnvironment(workspace, environment.id)
	let targets = runs.filter((record) => isAlive(record.pid))
	if (identityInput !== undefined) {
		const identity = normalizePlayerName(identityInput)
		if (identity === undefined) {
			throw new Error(`invalid player identity "${identityInput}": use 1-16 letters, digits or "_"`)
		}
		const matching = runs.filter((record) => record.kind === 'client' && record.identity === identity)
		if (matching.length === 0) throw new Error(`identity "${identity}" has not joined environment "${environment.id}"`)
		targets = matching.filter((record) => isAlive(record.pid)).slice(-1)
	} else {
		// Clients go first: the server outlives their disconnect handlers, and a
		// server stopped first would only make every client time out.
		targets = [
			...targets.filter((record) => record.kind === 'client').reverse(),
			...targets.filter((record) => record.kind === 'server').reverse(),
		]
	}
	const stopped: RunView[] = []
	for (const record of targets) {
		await stopConfig(workspace, { run: record.runId })
		const current = findRun(record.runId)
		if (current !== undefined) stopped.push(runView(current))
	}
	return { stopped }
}
