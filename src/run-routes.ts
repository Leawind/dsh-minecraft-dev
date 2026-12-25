/**
 * The settings page's transport: one exact Fetch route on the web carrier's
 * shared API channel. Remote namespaces are generated at the host's build time
 * from packages inside the host itself, so a third-party plugin cannot add one;
 * an exact route is the documented extension point for a plugin-owned endpoint,
 * and Connection applies the browser trust check and authentication before the
 * handler runs (only the owner Peer reaches an exact route).
 *
 * The route owns the page's configuration CRUD and the process actions the page
 * shares with `mc_run`; configuration files themselves stay plain files the
 * agent edits directly. It answers JSON in one envelope: `{ ok: true, value }`
 * or `{ ok: false, error }`.
 */

import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
	activeRunWorkspaces,
	configStates,
	forgetConfig,
	readLogTail,
	runViews,
	sendRunCommand,
	startConfig,
	stopConfig,
	storeConfig,
	type RunView,
} from './run-service.ts'
import {
	ensureEnvironmentServer,
	environmentView,
	environmentViews,
	joinEnvironment,
	stopEnvironment,
	type EnvironmentView,
} from './environment-service.ts'
import { readEnvironment } from './environments.ts'
import { discoverStores, type RunStore } from './run-store.ts'
import { worktreePaths } from './worktrees.ts'
import { DEFAULT_JDWP_PORT, configKind, type RunConfig } from './runs.ts'
import type { WorkspaceGroupRoot } from './workspace-group.ts'

/** Document-relative path the page calls; see `src/client/client.tsx`. */
export const RUNS_ROUTE = '/api/minecraft-dev/runs'

/** One configuration as the page needs it: everything the form edits, plus its process. */
export interface ConfigView {
	id: string
	description?: string
	task?: string
	command?: string
	args: string[]
	env: Record<string, string>
	debug: boolean
	jdwpPort: number
	classes: string[]
	kind: 'client' | 'server'
	isolatedDesktop: boolean
	/** false keeps Minecraft's own window title; a string is the bracket name */
	windowTitle?: string | boolean
	/** client window size, when these launch at a custom size */
	windowWidth?: number
	windowHeight?: number
	/**
	 * Fields the page does not edit. They travel with the view so that saving from
	 * the form keeps them instead of dropping what the agent configured.
	 */
	carried?: Record<string, unknown>
	running: boolean
	/** Every run of this configuration, oldest first. */
	runs: RunView[]
	runId?: string
	logPath?: string
	pid?: number
	/** the config file is gone; only running instances are left */
	unavailable?: boolean
}

/** One store and the configurations it holds, as the page's tree shows it. */
export interface StoreView extends RunStore {
	configs: ConfigView[]
	/** multiplayer environments defined by this checkout */
	environments: EnvironmentView[]
	/** path relative to the DSH Workspace group, or absolute when outside it */
	groupRelative: string
	/** the checkout directory is gone; its live runs remain viewable */
	removed?: boolean
}

/** What one action returns; the page re-reads the whole list after every write. */
interface RunRouteValue {
	configs?: ConfigView[]
	/** The directory those configs came from, so the page can name it. */
	workspace?: string
	/** Every store under the Session's workspace, the root first. */
	stores?: StoreView[]
	/** The DSH Workspace whose tree contains the Session; its path roots the page tree. */
	workspaceRoot?: WorkspaceGroupRoot
	/** One environment after a join/start/stop action. */
	environment?: EnvironmentView
	run?: RunView
	logs?: { runId: string; lines: string[]; alive: boolean; kind: 'client' | 'server' }
	command?: { runId: string; command: string; responses: string[] }
}

/** Host-side facts the route needs; the page only sends a Session id. */
export interface RunRouteDeps {
	/** The directory a Session works in, which is its workspace. */
	workspaceOfSession(sessionId: string): Promise<string | undefined>
	/** The DSH Workspace group that contains that directory, when the Host knows it. */
	workspaceRootOfSession?(sessionId: string, workspace: string): Promise<WorkspaceGroupRoot | undefined>
}

interface RunRouteRequest {
	action?: unknown
	/** The Session the page belongs to; its working directory is the workspace. */
	sessionId?: unknown
	/** An explicit workspace path; used by tests and by callers without a Session. */
	workspace?: unknown
	config?: unknown
	/** The id an edited configuration had before it was renamed. */
	previousId?: unknown
	id?: unknown
	run?: unknown
	environment?: unknown
	identity?: unknown
	lines?: unknown
	command?: unknown
}

/** Everything the handler needs from the host; a test supplies its own. */
const ACTIONS = [
	'list',
	'stores',
	'save',
	'delete',
	'start',
	'stop',
	'logs',
	'command',
	'environment-start',
	'environment-join',
	'environment-stop',
] as const

/** The parts of a configuration only the agent writes, kept verbatim for the page. */
function carriedFields(config: RunConfig): Record<string, unknown> | undefined {
	const carried: Record<string, unknown> = {
		...(config.kind === undefined ? {} : { kind: config.kind }),
		...(config.gameDir === undefined ? {} : { gameDir: config.gameDir }),
		...(config.rconPort === undefined ? {} : { rconPort: config.rconPort }),
		...(config.quickPlay === undefined ? {} : { quickPlay: config.quickPlay }),
		...(config.world === undefined ? {} : { world: config.world }),
	}
	return Object.keys(carried).length === 0 ? undefined : carried
}

function configView(config: RunConfig, runs: RunView[]): ConfigView {
	const run = [...runs].reverse().find((entry) => entry.alive) ?? runs.at(-1)
	return {
		id: config.id,
		...(config.description === undefined ? {} : { description: config.description }),
		...(config.task ? { task: config.task } : {}),
		...(config.command ? { command: config.command } : {}),
		args: config.args ?? [],
		env: config.env ?? {},
		debug: config.debug === true,
		jdwpPort: config.jdwpPort ?? DEFAULT_JDWP_PORT,
		classes: config.classes ?? [],
		kind: configKind(config),
		isolatedDesktop: config.isolatedDesktop === true,
		...(config.windowTitle === undefined ? {} : { windowTitle: config.windowTitle }),
		...(config.windowWidth === undefined ? {} : { windowWidth: config.windowWidth }),
		...(config.windowHeight === undefined ? {} : { windowHeight: config.windowHeight }),
		...(carriedFields(config) === undefined ? {} : { carried: carriedFields(config) }),
		running: runs.some((entry) => entry.alive),
		runs,
		...(run === undefined ? {} : { runId: run.runId, logPath: run.logPath, pid: run.pid }),
	}
}

/** Workspace directories the page may write to; a path that is not a directory is refused. */
async function requireWorkspace(value: unknown): Promise<string> {
	const workspace = typeof value === 'string' ? value.trim() : ''
	if (!workspace) throw new Error('workspace is required')
	if (!path.isAbsolute(workspace)) throw new Error('workspace must be an absolute path')
	const stats = await stat(workspace).catch(() => undefined)
	if (stats === undefined || !stats.isDirectory()) throw new Error(`${workspace} is not a directory`)
	return workspace
}

/** The workspace a request works on: the Session's own directory, or an explicit path. */
async function workspaceOf(body: RunRouteRequest, deps: RunRouteDeps, mustExist: boolean): Promise<string> {
	// An explicit directory wins: the page sends one when the configs live in a
	// worktree below the Session's workspace, which it discovered and showed.
	if (typeof body.workspace === 'string' && body.workspace.trim() !== '') {
		return mustExist ? requireWorkspace(body.workspace) : readWorkspace(body.workspace)
	}
	const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
	const named = sessionId === '' ? body.workspace : await deps.workspaceOfSession(sessionId)
	if (sessionId !== '' && named === undefined) throw new Error(`session ${sessionId} has no working directory`)
	return mustExist ? requireWorkspace(named) : readWorkspace(named)
}

/** The DSH Workspace group for the stores request; an explicit path stands alone. */
async function workspaceRootOf(body: RunRouteRequest, deps: RunRouteDeps, base: string): Promise<WorkspaceGroupRoot> {
	const explicit = typeof body.workspace === 'string' && body.workspace.trim() !== ''
	const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
	if (!explicit && sessionId !== '' && deps.workspaceRootOfSession !== undefined) {
		const root = await deps.workspaceRootOfSession(sessionId, base)
		if (root !== undefined) return root
	}
	return { path: base, title: path.basename(base) || base }
}

/** A store's path in the page tree: inside the Workspace group, or absolute when outside. */
function groupRelativeOf(root: string, store: RunStore): string {
	const relative = path.relative(root, store.workspace)
	const inside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
	return inside ? relative.split(path.sep).join('/') : store.workspace
}

/** The workspace a read-only action names; it may point at a directory that has no configs yet. */
function readWorkspace(value: unknown): string {
	const workspace = typeof value === 'string' ? value.trim() : ''
	if (!workspace) throw new Error('workspace is required')
	if (!path.isAbsolute(workspace)) throw new Error('workspace must be an absolute path')
	return workspace
}

function targetOf(body: RunRouteRequest): { run?: string; id?: string } {
	return {
		...(typeof body.run === 'string' && body.run !== '' ? { run: body.run } : {}),
		...(typeof body.id === 'string' && body.id !== '' ? { id: body.id } : {}),
	}
}

async function isDirectory(dir: string): Promise<boolean> {
	const stats = await stat(dir).catch(() => undefined)
	return stats?.isDirectory() === true
}

function pathKey(dir: string): string {
	const resolved = path.resolve(dir)
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function within(parent: string, child: string): boolean {
	const relative = path.relative(parent, child)
	return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** A live run's workspace, placed like discoverStores would place it relative to base. */
function storeOfWorkspace(base: string, workspace: string): RunStore {
	const relative = path.relative(base, workspace)
	const inside = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
	return {
		workspace,
		title: path.basename(workspace),
		count: 0,
		relative: inside ? relative.split(path.sep).join('/') : workspace,
	}
}

/** Run every action against the current files and processes. */
async function dispatch(body: RunRouteRequest, deps: RunRouteDeps): Promise<RunRouteValue> {
	const action = typeof body.action === 'string' ? body.action : ''
	if (!(ACTIONS as readonly string[]).includes(action)) throw new Error(`unsupported action: ${action || '(none)'}`)

	if (action === 'stores') {
		// The Session's own directory is the base; the stores found below it are
		// where a worktree layout keeps its configs. Each store carries its configs
		// and its path inside the DSH Workspace, so the page can render every
		// worktree in one expandable tree without calling sibling checkouts outside.
		const base = await workspaceOf(body, deps, false)
		const stores = await discoverStores(base, worktreePaths)
		const root = await workspaceRootOf(body, deps, base)
		const known = new Set(stores.map((store) => pathKey(store.workspace)))
		const extra = new Map<string, RunStore>()
		for (const workspace of activeRunWorkspaces()) {
			const key = pathKey(workspace)
			if (known.has(key)) continue
			if (!within(root.path, workspace) && !within(base, workspace)) continue
			extra.set(key, storeOfWorkspace(base, workspace))
		}
		return {
			stores: await Promise.all(
				[...stores, ...extra.values()].map(async (store) => {
					const configs = await configViews(store.workspace)
					const environments = await environmentViews(store.workspace)
					return {
						...store,
						count: configs.length,
						groupRelative: groupRelativeOf(root.path, store),
						configs,
						environments,
						...((await isDirectory(store.workspace)) ? {} : { removed: true }),
					}
				}),
			),
			workspace: base,
			workspaceRoot: root,
		}
	}

	if (action === 'logs') {
		const workspace = await workspaceOf(body, deps, false)
		const lines = Math.min(Math.max(Number.isFinite(body.lines) ? Number(body.lines) : 200, 1), 2000)
		const tail = await readLogTail(workspace, targetOf(body), lines)
		return {
			logs: { runId: tail.run.runId, lines: tail.lines, alive: tail.run.alive, kind: tail.run.kind },
		}
	}

	if (action === 'command') {
		const workspace = await workspaceOf(body, deps, false)
		const command = typeof body.command === 'string' ? body.command : ''
		if (command.trim() === '') throw new Error('command is required')
		return { command: await sendRunCommand(workspace, targetOf(body), command) }
	}

	if (action === 'start') {
		const workspace = await workspaceOf(body, deps, true)
		const id = typeof body.id === 'string' ? body.id : ''
		if (!id) throw new Error('id is required for start')
		const run = await startConfig(workspace, id, 'ui')
		return { configs: await configViews(workspace), run }
	}

	if (action === 'stop') {
		const workspace = await workspaceOf(body, deps, false)
		await stopConfig(workspace, targetOf(body))
		return { configs: await configViews(workspace) }
	}

	if (action === 'save') {
		const workspace = await workspaceOf(body, deps, true)
		const previousId = typeof body.previousId === 'string' ? body.previousId : undefined
		await storeConfig(workspace, typeof body.config === 'object' && body.config !== null ? body.config : {}, previousId)
		return { configs: await configViews(workspace) }
	}

	if (action === 'delete') {
		const workspace = await workspaceOf(body, deps, true)
		const id = typeof body.id === 'string' ? body.id : ''
		if (!id) throw new Error('id is required for delete')
		await forgetConfig(workspace, id)
		return { configs: await configViews(workspace) }
	}

	if (action === 'environment-start' || action === 'environment-join' || action === 'environment-stop') {
		const workspace = await workspaceOf(body, deps, true)
		const id = typeof body.environment === 'string' ? body.environment.trim() : ''
		if (!id) throw new Error('environment is required')
		const environment = await readEnvironment(workspace, id)
		if (environment === undefined) throw new Error(`no environment with id "${id}" in ${workspace}`)
		if (action === 'environment-start') {
			const ensured = await ensureEnvironmentServer(workspace, environment, 'ui')
			if (ensured.server === undefined) throw new Error(`environment "${id}" has no server`)
			return { environment: await environmentView(workspace, environment) }
		}
		if (action === 'environment-join') {
			const identity = typeof body.identity === 'string' ? body.identity : ''
			if (identity.trim() === '') throw new Error('identity is required to join an environment')
			const joined = await joinEnvironment(workspace, id, identity, 'ui')
			return { environment: await environmentView(workspace, environment), run: joined.run }
		}
		const identity = typeof body.identity === 'string' && body.identity.trim() !== '' ? body.identity : undefined
		await stopEnvironment(workspace, id, identity)
		return { environment: await environmentView(workspace, environment) }
	}

	const workspace = await workspaceOf(body, deps, false)
	return { configs: await configViews(workspace), workspace }
}

async function configViews(workspace: string): Promise<ConfigView[]> {
	const states = await configStates(workspace)
	const views = states.map(({ config, runs }) => configView(config, runs))
	const present = new Set(views.map((view) => view.id))
	const missing = new Map<string, RunView[]>()
	for (const run of runViews(workspace)) {
		if (present.has(run.configId)) continue
		const runs = missing.get(run.configId)
		if (runs === undefined) missing.set(run.configId, [run])
		else runs.push(run)
	}
	for (const [id, runs] of [...missing].sort(([left], [right]) => left.localeCompare(right))) {
		const latest = [...runs].reverse().find((run) => run.alive)
		if (latest === undefined) continue
		views.push({
			id,
			args: [],
			env: {},
			debug: latest.jdwpPort !== undefined,
			jdwpPort: latest.jdwpPort ?? DEFAULT_JDWP_PORT,
			classes: [],
			kind: latest.kind,
			isolatedDesktop: false,
			running: true,
			runs,
			runId: latest.runId,
			logPath: latest.logPath,
			pid: latest.pid,
			unavailable: true,
		})
	}
	return views
}

/** Answer one request; never throws, so a business error keeps its message on the wire. */
export async function handleRunRequest(request: Request, deps: RunRouteDeps): Promise<Response> {
	let body: RunRouteRequest
	try {
		body = (await request.json()) as RunRouteRequest
	} catch {
		return json({ ok: false, error: 'request body is not JSON' }, 400)
	}
	if (body === null || typeof body !== 'object') return json({ ok: false, error: 'request body is not an object' }, 400)
	try {
		return json({ ok: true, value: await dispatch(body, deps) }, 200)
	} catch (error) {
		return json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 200)
	}
}

function json(payload: unknown, status: number): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8' },
	})
}

/** The `connection` member this route needs; structural, so a tapeless host still loads. */
interface ConnectionRoutes {
	fetch?: {
		register(route: {
			path: string
			methods: readonly string[]
			requestBody: 'buffered' | 'streaming'
			fetch: (request: Request) => Promise<Response>
		}): () => Promise<void>
	}
}

/**
 * Register the route once the web composition provides `connection`. A host
 * without it (a CLI or a minimal test composition) simply never registers, and
 * the plugin keeps working through `mc_run`.
 */
export function registerRunRoutes(ctx: Context, deps: RunRouteDeps): void {
	if (typeof ctx.inject !== 'function') return
	ctx.inject(['connection'], (scope: Context) => {
		const connection = (scope as unknown as { connection?: ConnectionRoutes }).connection
		if (connection === undefined || typeof connection.fetch?.register !== 'function') return undefined
		return connection.fetch.register({
			path: RUNS_ROUTE,
			methods: ['POST'],
			requestBody: 'buffered',
			fetch: (request: Request) => handleRunRequest(request, deps),
		})
	})
}
