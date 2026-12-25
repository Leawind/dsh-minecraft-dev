/**
 * Getting a save without knowing a single byte of the save format.
 *
 * A save is written only by the game that owns it: the target's own dedicated
 * server generates it once, the plugin moves the result into the client's
 * `saves/` and caches it. That keeps every version-specific detail — level.dat,
 * generators, data versions, world-gen settings — inside the game, which is the
 * only place that never goes stale.
 */

import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { WorldSpec } from './world.ts'

/** The `level-type` lines for a flat or a normal world. */
function levelTypeLines(flat: boolean): string[] {
	if (!flat) return ['level-type=minecraft:normal', 'level-type=normal']
	return ['level-type=flat', 'level-type=minecraft:flat']
}

/** Settings the generating server is started with. */
export interface ServerSettings {
	/** `level-name`; the directory the server writes its world into */
	levelName: string
	flat: boolean
	seed: string
	gamemode: 'creative' | 'survival'
	/** RCON is on so the generation run can also serve as an end-to-end check */
	rconPort: number
	rconPassword: string
}

/**
 * A `server.properties` for a throwaway world.
 *
 * `level-type` is the one key whose spelling moved between versions; both the
 * plain name and the namespaced one are given, and the game keeps whichever it
 * understands (an unknown key is a warning in the server log, not a failure).
 */
export function serverPropertiesFor(settings: ServerSettings): string {
	const seed = settings.seed.trim() === '' ? '0' : settings.seed.trim()
	const lines = [
		`level-name=${settings.levelName}`,
		// `flat` is the one key whose spelling moved; both forms are written and the
		// game keeps whichever it knows (an unknown value is a warning, not a failure).
		...levelTypeLines(settings.flat),
		`level-seed=${seed}`,
		`gamemode=${settings.gamemode}`,
		'generate-structures=false',
		'online-mode=false',
		'spawn-npcs=false',
		'spawn-animals=false',
		'spawn-monsters=false',
		'sync-chunk-writes=false',
		'enable-command-block=true',
		'enable-rcon=true',
		`rcon.port=${settings.rconPort}`,
		`rcon.password=${settings.rconPassword}`,
		'motd=dsh-minecraft-dev generation server',
		'',
	]
	return lines.join('\n')
}

/**
 * The task that starts the same target's dedicated server.
 *
 * A project that names its tasks differently can say so; otherwise the client
 * task is recognised by the `runClient` half it always has, and the server half
 * follows the same convention. This is about task names, not about versions.
 */
export function serverTaskOf(task: string | undefined, explicit: string | undefined): string | undefined {
	const named = explicit?.trim()
	if (named !== undefined && named !== '') return named
	if (task === undefined) return undefined
	const replaced = task.replace(/(run)Client\b/i, '$1Server')
	return replaced === task ? undefined : replaced
}

/**
 * Where the dedicated server writes its game directory.
 *
 * ModDevGradle keeps it in `run/server` beside the client's `run/`; Loom runs
 * both in `run/`. The configuration says which, because the answer is a fact
 * about the project rather than something to guess.
 */
export function serverGameDirOf(workspace: string, clientGameDir: string, explicit: string | undefined): string {
	const named = explicit?.trim()
	if (named !== undefined && named !== '') return path.isAbsolute(named) ? named : path.join(workspace, named)
	return path.join(clientGameDir, 'server')
}

/** A cache directory name for one target, safe on every filesystem. */
export function cacheKeyOf(task: string | undefined): string {
	const base = (task ?? 'run')
		.replace(/^:+/, '')
		.replace(/[:\\/]+/g, '-')
		.replace(/[^A-Za-z0-9._-]/g, '_')
	return base === '' ? 'run' : base
}

export interface GeneratedSave {
	/** the directory holding the world the server wrote */
	world: string
	/** the save name it will be copied to */
	name: string
	notes: string[]
}

/** The world directories a dedicated server leaves in its game directory. */
export async function serverWorldDirs(gameDir: string, levelName: string): Promise<string[]> {
	const preferred = [path.join(gameDir, levelName), path.join(gameDir, 'world')]
	const present: string[] = []
	for (const candidate of preferred) {
		if (await hasLevelDat(candidate)) present.push(candidate)
	}
	if (present.length > 0) return present
	// A project that pinned another name: take whatever single world is there.
	const entries = await readdir(gameDir, { withFileTypes: true }).catch(() => [])
	const worlds = entries
		.filter((entry) => entry.isDirectory() && (entry.name === 'world' || entry.name.startsWith('world')))
		.map((entry) => path.join(gameDir, entry.name))
	for (const world of worlds) if (await hasLevelDat(world)) present.push(world)
	return present
}

async function hasLevelDat(dir: string): Promise<boolean> {
	try {
		await readFile(path.join(dir, 'level.dat'))
		return true
	} catch {
		return false
	}
}

/** Copy a finished world into a save name, replacing whatever was there. */
export async function installSave(world: string, saveDir: string): Promise<void> {
	await rm(saveDir, { recursive: true, force: true })
	await mkdir(path.dirname(saveDir), { recursive: true })
	await cp(world, saveDir, { recursive: true, force: true })
}

/** Move a world out of a scratch directory, falling back to a copy across devices. */
export async function moveDir(from: string, to: string): Promise<void> {
	await rm(to, { recursive: true, force: true })
	await mkdir(path.dirname(to), { recursive: true })
	try {
		await rename(from, to)
	} catch {
		await cp(from, to, { recursive: true, force: true })
		await rm(from, { recursive: true, force: true })
	}
}

/** Whether a directory already looks like a save this game can open. */
export async function isSaveDir(dir: string): Promise<boolean> {
	return hasLevelDat(dir)
}

/** The properties a generation run needs, from the world spec. */
export function settingsOf(
	world: WorldSpec,
	levelName: string,
	rconPort: number,
	rconPassword: string,
): ServerSettings {
	return {
		levelName,
		flat: world.flat !== false,
		seed: world.seed ?? 'dsh',
		gamemode: world.gamemode ?? 'creative',
		rconPort,
		rconPassword,
	}
}

/** Save a copy of the generated world so the next workspace does not regenerate it. */
export async function cacheSave(world: string, cacheDir: string, meta: Record<string, unknown>): Promise<void> {
	await rm(cacheDir, { recursive: true, force: true })
	await mkdir(cacheDir, { recursive: true })
	await cp(world, path.join(cacheDir, 'world'), { recursive: true, force: true })
	await writeFile(path.join(cacheDir, 'meta.json'), `${JSON.stringify(meta, undefined, '\t')}\n`, 'utf8')
}

/** The cached world for a target, when one was produced before. */
export async function cachedWorld(cacheDir: string, task: string): Promise<string | undefined> {
	const world = path.join(cacheDir, 'world')
	if (!(await hasLevelDat(world))) return undefined
	try {
		const meta = JSON.parse(await readFile(path.join(cacheDir, 'meta.json'), 'utf8')) as { task?: string }
		if (meta.task !== undefined && meta.task !== task) return undefined
	} catch {
		// Without metadata the cache is still a save some game wrote; use it.
	}
	return world
}
