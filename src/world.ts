/**
 * Getting a client into a world without a human clicking through menus.
 *
 * Two halves, both of them boring on purpose:
 *
 * - quick play: since 1.20 the client accepts `--quickPlaySingleplayer <save>` on
 *   its command line, which skips the title screen. A Gradle `runClient` is a
 *   JavaExec task, so the arguments cannot come from our own command line; they
 *   are appended inside the build through an init script.
 * - the save: a save is only ever produced by the target's own game — reused when
 *   it is already there, otherwise written by that target's dedicated server, which
 *   is why no version of the save format lives in this plugin.
 *
 * The filesystem work is deliberately thin; decisions live in pure functions.
 */

import { constants } from 'node:fs'
import { access, readdir } from 'node:fs/promises'
import path from 'node:path'
import { gzipSync } from 'node:zlib'

/** Straight-into-the-world arguments, mirroring the client's quick-play flags. */
export interface QuickPlay {
	/** save directory name to open, or absent */
	singleplayer?: string
	/** `host`, `host:port`; absent unless the run is a multiplayer one */
	multiplayer?: string
	/** path to the quick-play file the game reads, passed through untouched */
	path?: string
	/**
	 * How the flags reach the game.
	 *
	 * `init-script` (the default) appends them inside the build, which is the only
	 * way that composes with program arguments a build already configured —
	 * ModStitch's DevLaunch tasks even carry the main class there, so Gradle's
	 * `--args` would replace it and the run would start with no main class.
	 * `args` rides `--args` instead: one less generated file, but it **replaces**
	 * the task's arguments, so it only suits a build that sets none.
	 */
	via?: 'args' | 'init-script'
}

/** The save a run opens. */
export interface WorldSpec {
	/** an existing save to copy: a name under the game directory's saves, or an absolute path */
	from?: string
	/** `creative` unless said otherwise; written into the generating server's properties */
	gamemode?: 'creative' | 'survival'
	/** superflat terrain, which generates fast and is what a smoke test wants */
	flat?: boolean
	/** numeric or textual seed for the generating server */
	seed?: string
	/** throw the existing save away and produce a fresh one */
	reset?: boolean
}

/** What provisioning did, for the caller's notes. */
export interface ProvisionResult {
	/** absolute save directory */
	saves?: string
	gameDir: string
	/** whether a save was materialized by this call */
	created: boolean
	/** how the game directory was chosen */
	gameDirSource: 'config' | 'probe' | 'default'
	notes: string[]
}

/** Game directories a Gradle run may use, in the order worth probing. */
export const GAME_DIR_CANDIDATES = ['run/client', 'run', 'runs/client', 'runs', '.minecraft']

/** The save name quick play will open, or undefined when the run does not enter one. */
export function worldNameOf(quickPlay: QuickPlay | undefined): string | undefined {
	const name = quickPlay?.singleplayer?.trim()
	return name === undefined || name === '' ? undefined : name
}

/**
 * The client arguments that enter a world.
 *
 * Only one quick-play target may be given: the client refuses a second one, and
 * a single-player save plus a server address has no meaning anyway.
 */
export function quickPlayArgs(quickPlay: QuickPlay | undefined): string[] {
	if (quickPlay === undefined) return []
	const singleplayer = quickPlay.singleplayer?.trim() ?? ''
	const multiplayer = quickPlay.multiplayer?.trim() ?? ''
	if (singleplayer !== '' && multiplayer !== '') {
		throw new Error('quickPlay: singleplayer and multiplayer are mutually exclusive')
	}
	const args: string[] = []
	// The value rides on the flag: the option is a required argument in some
	// versions and an optional one in others, and an optional argument is only read
	// from the attached form — one spelling that both accept.
	if (singleplayer !== '') args.push(`--quickPlaySingleplayer=${singleplayer}`)
	if (multiplayer !== '') args.push('--quickPlayMultiplayer', multiplayer)
	// The file form wins in the game, so it goes last and only when nothing else
	// was asked for.
	if (args.length === 0 && quickPlay.path !== undefined && quickPlay.path.trim() !== '') {
		args.push('--quickPlayPath', quickPlay.path.trim())
	}
	return args
}

/** Quote one argument for the Gradle init script's Groovy string literal. */
function quote(value: string): string {
	return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

/**
 * The init script a run is started with: ANSI-coloured logs, JDWP when asked
 * for, and extra JVM/program arguments for the one configured Gradle task.
 *
 * A run's command line belongs to Gradle, so these have to be injected inside
 * the build. The guard names the exact task: configuring every JavaExec would
 * also give JDWP, title markers, and quick-play flags to unrelated JavaExec
 * tasks the build happens to configure or run.
 */
export function runInitScript(options: {
	task: string
	jdwpPort?: number
	programArgs?: readonly string[]
	extraJvmArgs?: readonly string[]
}): string {
	const task = options.task.trim()
	if (task === '') throw new Error('a run init script needs a task')
	const guard = task.startsWith(':')
		? `path == ${quote(task)}`
		: task.includes(':')
			? `path == ${quote(`:${task}`)}`
			: `name == ${quote(task)}`
	const lines = ['// Generated for one run by dsh-minecraft-dev; rewritten on every start.']
	const programArgs = options.programArgs ?? []
	// Fabric Loom's generated log4j2 layout defaults `disableAnsi` to true and
	// only turns it off for IDE projects run with a rich console. Since this run's
	// stdout is a pipe (and Gradle runs with --console=plain), the game's own
	// logger would otherwise strip the ANSI styling before it reaches the log.
	const conditions: string[] = [`            jvmArgs '-Dfabric.log.disableAnsi=false'`]
	for (const arg of options.extraJvmArgs ?? []) conditions.push(`            jvmArgs ${quote(arg)}`)
	if (options.jdwpPort !== undefined)
		conditions.push(
			`            jvmArgs '-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${options.jdwpPort}'`,
		)
	if (programArgs.length > 0) {
		// A command-line argument provider, not `args`: a run task may be configured
		// again before it executes (ModStitch resets its argument list from a doFirst,
		// and the main class lives in it), while providers are appended afterwards and
		// nothing clears them.
		const list = programArgs.map(quote).join(', ')
		conditions.push(
			[
				'            argumentProviders.add(new CommandLineArgumentProvider() {',
				`                Iterable<String> asArguments() { return [ ${list} ] }`,
				'            })',
			].join(String.fromCharCode(10)),
		)
	}
	return `${lines.join('\n')}
allprojects {
    tasks.withType(JavaExec).configureEach {
        if (${guard}) {
${conditions.join('\n')}
        }
    }
}
`
}

async function exists(target: string): Promise<boolean> {
	try {
		await access(target, constants.F_OK)
		return true
	} catch {
		return false
	}
}

/**
 * The game directory a run writes into.
 *
 * `run/` is Loom's, `run/client` what a few other setups use; a directory that
 * already holds `options.txt`, `saves/` or `logs/` has certainly been a game
 * directory before, so that evidence wins over the name. Without any evidence the
 * first existing candidate is taken, and with no candidate at all the plugin
 * says which one it assumed instead of pretending to know.
 */
export async function resolveGameDir(
	workspace: string,
	configured: string | undefined,
): Promise<{ dir: string; source: 'config' | 'probe' | 'default' }> {
	const explicit = configured?.trim() ?? ''
	if (explicit !== '') {
		return { dir: path.isAbsolute(explicit) ? explicit : path.join(workspace, explicit), source: 'config' }
	}
	const evidential: string[] = []
	const existing: string[] = []
	for (const candidate of GAME_DIR_CANDIDATES) {
		const dir = path.join(workspace, candidate)
		if (!(await exists(dir))) continue
		existing.push(dir)
		for (const evidence of ['options.txt', 'saves', 'logs']) {
			if (await exists(path.join(dir, evidence))) {
				evidential.push(dir)
				break
			}
		}
	}
	if (evidential.length > 0) return { dir: evidential[0] as string, source: 'probe' }
	if (existing.length > 0) return { dir: existing[0] as string, source: 'probe' }
	return { dir: path.join(workspace, GAME_DIR_CANDIDATES[0] as string), source: 'default' }
}

/**
 * Make sure the save a run will open exists, materializing it when it does not.
 *
 * Nothing is written when the save is already there unless `reset` is set: a
 * world a person built in is worth more than a deterministic starting point.
 * @param workspace - the run's workspace.
 * @param config - game directory and world spec of the run.
 * @param worldName - the save directory name, which is what quick play opens.
 */

/** The save directories a game directory holds, newest first; used to suggest a world name. */
export async function listSaves(gameDir: string): Promise<string[]> {
	try {
		const entries = await readdir(path.join(gameDir, 'saves'), { withFileTypes: true })
		return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
	} catch {
		return []
	}
}
