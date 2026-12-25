/**
 * Minecraft: Java Edition mod development tooling.
 *
 * The plugin registers model-facing tools that answer questions the model
 * cannot answer from memory — which Minecraft versions exist and what they
 * require, which Java runtimes this machine actually provides, and which
 * classes a running development client can accept redfinition for — plus the
 * settings page's endpoint over the workspace's run configuration files.
 *
 * Every tool is stateless and takes explicit arguments. The plugin never
 * inspects a project, infers its build system, or stores project state.
 */

import type { Context } from '@deepseek-ai/cordis'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerHotReloadTools } from './hot-reload.ts'
import { registerRunRoutes } from './run-routes.ts'
import { registerRunTools } from './run-tools.ts'
import { registerJavaTools } from './java.ts'
import { restoreRuns } from './run-state.ts'
import { dataDir } from './runs.ts'
import { registerSkills, type SkillRegistrar } from './skills.ts'
import { registerVersionTools } from './versions.ts'
import { serviceOf } from './services.ts'
import { createToolGate } from './activation.ts'
import { workspaceGroupRoot, type WorkspaceGroupMember, type WorkspaceGroupRoot } from './workspace-group.ts'

export const name = 'minecraft-dev'
export const inject = ['tools']

export function apply(ctx: Context): void {
	restoreRuns(path.join(dataDir(), 'run-state.json'))
	const when = createToolGate(ctx)
	registerVersionTools(ctx, when)
	registerJavaTools(ctx, when)
	registerHotReloadTools(ctx, defaultWorkspace(ctx), when)
	registerRunTools(ctx, defaultWorkspace(ctx), when)
	registerRunRoutes(ctx, {
		workspaceOfSession: (sessionId) => sessionWorkspace(ctx, sessionId),
		workspaceRootOfSession: (sessionId, workspace) => sessionWorkspaceGroup(ctx, sessionId, workspace),
	})
	// A preset row cannot name this package: preset rows resolve from the dsh
	// installation, not from the profile that installed this plugin. The skills
	// register here instead, into the registry layer of the scope this entry
	// mounts under, and the catalog merges it into every session of the profile.
	// The registry may arrive after this entry does, so the registration waits in
	// its own fiber rather than holding the whole plugin back.
	ctx.inject(['skills'], (scope) => {
		const skills = serviceOf<SkillRegistrar>(scope, 'skills')
		if (skills !== undefined) registerSkills(skills, skillRoot())
	})
}

/** Absolute path of the bundled skill root. */
function skillRoot(): string {
	return fileURLToPath(new URL('../skills/', import.meta.url))
}

/**
 * The directory a Session works in, which is its workspace.
 *
 * The page sends only the Session id: the slots hand a registered component no
 * React context, so it cannot read the workspace list itself. Stored session
 * headers carry the directory, which answers for sessions this process is not
 * running; the live store and the workspace registry are cheaper checks first.
 */
async function sessionWorkspace(ctx: Context, sessionId: string): Promise<string | undefined> {
	const live = serviceOf<{ get?: (id: string) => { header?: { cwd?: string } } | undefined }>(ctx, 'sessions')
	const liveCwd = live?.get?.(sessionId)?.header?.cwd
	if (typeof liveCwd === 'string' && liveCwd !== '') return liveCwd

	for (const row of workspaceRecords(ctx)) {
		if (row.sessionIds?.includes(sessionId) === true) return row.path
	}

	const persistence = serviceOf<{ list?: () => Promise<readonly { header?: { id?: string; cwd?: string } }[]> }>(
		ctx,
		'sessionPersistence',
	)
	try {
		const snapshots = await persistence?.list?.()
		for (const snapshot of snapshots ?? []) {
			const header = snapshot.header
			if (header?.id !== sessionId) continue
			if (typeof header.cwd === 'string' && header.cwd !== '') return header.cwd
		}
	} catch {
		return undefined
	}
	return undefined
}

/**
 * The DSH Workspace group of a Session.
 *
 * The directory a Session works in can be a Worktree nested inside a registered
 * Workspace. DSH's workspace-tree view puts such a Session under the outer
 * Workspace; the page roots its own tree there too. A Host without any
 * Workspace records answers undefined and the page falls back to the Session's
 * directory.
 */
async function sessionWorkspaceGroup(
	ctx: Context,
	sessionId: string,
	workspace: string,
): Promise<WorkspaceGroupRoot | undefined> {
	const rows = workspaceRecords(ctx)
	if (rows.length === 0) return undefined
	return workspaceGroupRoot(rows, sessionId, workspace)
}

/** Workspace records the session group rule may use; malformed entries are ignored. */
function workspaceRecords(ctx: Context): readonly WorkspaceGroupMember[] {
	const registry = serviceOf<{ list?: () => unknown }>(ctx, 'workspaceRegistry')
	try {
		const rows = registry?.list?.()
		if (!Array.isArray(rows)) return []
		const records: WorkspaceGroupMember[] = []
		for (const row of rows) {
			if (row === null || typeof row !== 'object') continue
			const path = (row as { path?: unknown }).path
			if (typeof path !== 'string' || path === '') continue
			const title = (row as { title?: unknown }).title
			const sessionIds = (row as { sessionIds?: unknown }).sessionIds
			records.push({
				path,
				...(typeof title === 'string' ? { title } : {}),
				...(Array.isArray(sessionIds)
					? { sessionIds: sessionIds.filter((id): id is string => typeof id === 'string') }
					: {}),
			})
		}
		return records
	} catch {
		// A registry that cannot answer leaves grouping to the Session's directory.
		return []
	}
}

/** The host's default working directory, which a run config falls back to. */
function defaultWorkspace(ctx: Context): string | undefined {
	const get = (ctx as unknown as { get?: (name: string) => unknown }).get
	if (typeof get !== 'function') return undefined
	const service = get.call(ctx, 'workingDirectory')
	if (typeof service === 'string') return service
	if (service !== null && typeof service === 'object') {
		const value = (service as { path?: unknown }).path
		if (typeof value === 'string') return value
	}
	return undefined
}
