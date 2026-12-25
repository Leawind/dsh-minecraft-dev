/**
 * Run configurations: what to start, how to assemble the command, and what the
 * Gradle task list means. Pure functions only.
 */

import os from 'node:os'
import path from 'node:path'
import { quickPlayArgs, runInitScript, worldNameOf, type QuickPlay, type WorldSpec } from './world.ts'

export interface RunConfig {
	id: string
	/** Optional free-text note shown next to the id. */
	description?: string
	workspace: string
	/** Gradle task path, such as `:26.3-fabric:runClient`. */
	task?: string
	/** Shell-free command line, for runs that are not Gradle tasks. */
	command?: string
	args?: string[]
	env?: Record<string, string>
	/** Inject a JDWP agent so classes can be redefined while it runs. */
	debug?: boolean
	jdwpPort?: number
	/** Compiled class directories, relative to the workspace. */
	classes?: string[]
	/** What the run is, which decides how its readiness is read. Defaults from the task name. */
	kind?: 'client' | 'server'
	/** Game directory of this run; probed from the workspace when omitted. */
	gameDir?: string
	/** Enter a world on launch, skipping the title screen (1.20 and newer). */
	quickPlay?: QuickPlay
	/** The save the run opens: reuse it, or materialize it from the built-in template. */
	world?: WorldSpec
	/** RCON port for a server run; commands are sent here. */
	rconPort?: number
	/** the dedicated-server task of the same target, used to produce a save */
	serverTask?: string
	/** that server's game directory, when it is not `<gameDir>/server` */
	serverGameDir?: string
	/** Pass --offline to Gradle, so a run never reaches for the network. */
	offline?: boolean
	/**
	 * Windows only: run the game on a separate desktop so it does not cover or
	 * steal focus from the user's desktop. Window screenshots cannot see that
	 * desktop; the in-game framebuffer channel still works.
	 */
	isolatedDesktop?: boolean
	/**
	 * Keep the loader's mod-loading warning screen. It waits for a click, so quick
	 * play cannot run behind it; a client run turns it off unless this is true.
	 */
	showLoadWarnings?: boolean
	/**
	 * Client window label. Absent or true labels it with the checkout branch and
	 * configuration id; a string replaces the bracketed custom name; false leaves
	 * Minecraft's own title alone.
	 */
	windowTitle?: string | boolean
	/** Client window size in screen pixels; both dimensions or neither. */
	windowWidth?: number
	windowHeight?: number
}

/**
 * The fields one configuration file stores. Its id is the file name stem and
 * its workspace is the directory holding the file, so neither is written.
 */
export type RunConfigFile = Omit<RunConfig, 'id' | 'workspace'>

/** The largest window dimension the game receives as a Java int. */
const MAX_WINDOW_DIMENSION = 2_147_483_647

/** A window dimension is a positive Java int. */
export function isWindowDimension(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_WINDOW_DIMENSION
}

/** Whether a configuration runs a dedicated server. */
export function configKind(config: Pick<RunConfig, 'kind' | 'task' | 'command'>): 'client' | 'server' {
	if (config.kind !== undefined) return config.kind
	const name = config.task ?? config.command ?? ''
	return /(^|:)(run)?server($|:)/i.test(name) || /\bserver\b/i.test(name) ? 'server' : 'client'
}

export const DEFAULT_JDWP_PORT = 5005

/**
 * Runtime artifacts of this machine: run logs and the per-run Gradle init
 * script. Configuration is not here — it belongs to its workspace.
 */
export function dataDir(): string {
	const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
	return path.join(home, 'minecraft-dev')
}

export function logsDir(): string {
	return path.join(dataDir(), 'logs')
}

const CONFIG_FILE_FIELDS = new Set([
	'description',
	'task',
	'command',
	'args',
	'env',
	'debug',
	'jdwpPort',
	'classes',
	'kind',
	'gameDir',
	'quickPlay',
	'world',
	'rconPort',
	'serverTask',
	'serverGameDir',
	'offline',
	'isolatedDesktop',
	'showLoadWarnings',
	'windowTitle',
	'windowWidth',
	'windowHeight',
])

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringField(value: unknown, field: string): { value?: string; error?: string } {
	if (value === undefined) return {}
	if (typeof value !== 'string') return { error: `${field} must be a string` }
	return { value: value.trim() }
}

function booleanField(value: unknown, field: string): { value?: boolean; error?: string } {
	if (value === undefined) return {}
	if (typeof value !== 'boolean') return { error: `${field} must be a boolean` }
	return { value }
}

/**
 * Validate a configuration id, which is also the stem of its file name.
 * The character set is shared across platforms; dots and reserved Windows
 * device names are refused because the file travels with the repository.
 */
export function validateConfigId(raw: unknown): { id?: string; error?: string } {
	if (typeof raw !== 'string') return { error: 'config id must be a string' }
	if (raw === '') return { error: 'config id is required' }
	if (!/^[A-Za-z0-9._-]+$/.test(raw)) {
		return { error: 'config id may only contain letters, digits, ".", "_" and "-"' }
	}
	if (raw === '.' || raw === '..' || raw.startsWith('.') || raw.endsWith('.')) {
		return { error: 'config id must not start or end with "."' }
	}
	if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(raw)) {
		return { error: `config id "${raw}" is a reserved Windows file name` }
	}
	return { id: raw }
}

/**
 * Validate the body of one configuration file, rejecting values the launcher
 * could not honour and fields that belong to the file rather than the config.
 */
export function validateConfigFile(raw: unknown): { config?: RunConfigFile; error?: string } {
	if (!isRecord(raw)) return { error: 'config must be an object' }
	for (const key of Object.keys(raw)) {
		if (key === 'id') return { error: 'id belongs to the file name, not the config file' }
		if (key === 'workspace') return { error: 'workspace belongs to the config directory, not the config file' }
		if (!CONFIG_FILE_FIELDS.has(key)) return { error: `unknown field "${key}"` }
	}

	const description = stringField(raw.description, 'description')
	if (description.error !== undefined) return { error: description.error }
	const task = stringField(raw.task, 'task')
	if (task.error !== undefined) return { error: task.error }
	const command = stringField(raw.command, 'command')
	if (command.error !== undefined) return { error: command.error }
	if (!task.value && !command.value) return { error: 'either task or command is required' }
	if (task.value && command.value) return { error: 'task and command are mutually exclusive' }

	let args: string[] = []
	if (raw.args !== undefined) {
		if (!Array.isArray(raw.args) || !raw.args.every((entry): entry is string => typeof entry === 'string')) {
			return { error: 'args must be an array of strings' }
		}
		args = raw.args
	}

	const env: Record<string, string> = {}
	if (raw.env !== undefined) {
		if (!isRecord(raw.env)) return { error: 'env must be an object of string values' }
		for (const [key, entry] of Object.entries(raw.env)) {
			if (typeof entry !== 'string') return { error: `env.${key} must be a string` }
			env[key] = entry
		}
	}

	const debug = booleanField(raw.debug, 'debug')
	if (debug.error !== undefined) return { error: debug.error }
	const offline = booleanField(raw.offline, 'offline')
	if (offline.error !== undefined) return { error: offline.error }
	const isolatedDesktop = booleanField(raw.isolatedDesktop, 'isolatedDesktop')
	if (isolatedDesktop.error !== undefined) return { error: isolatedDesktop.error }
	const showLoadWarnings = booleanField(raw.showLoadWarnings, 'showLoadWarnings')
	if (showLoadWarnings.error !== undefined) return { error: showLoadWarnings.error }

	let jdwpPort = DEFAULT_JDWP_PORT
	if (raw.jdwpPort !== undefined) {
		if (
			typeof raw.jdwpPort !== 'number' ||
			!Number.isInteger(raw.jdwpPort) ||
			raw.jdwpPort <= 0 ||
			raw.jdwpPort >= 65536
		) {
			return { error: 'jdwpPort must be an integer between 1 and 65535' }
		}
		jdwpPort = raw.jdwpPort
	}

	let classes: string[] = []
	if (raw.classes !== undefined) {
		if (!Array.isArray(raw.classes) || !raw.classes.every((entry): entry is string => typeof entry === 'string')) {
			return { error: 'classes must be an array of strings' }
		}
		classes = raw.classes
	}

	let kind: 'client' | 'server' | undefined
	if (raw.kind !== undefined) {
		if (raw.kind !== 'client' && raw.kind !== 'server') return { error: 'kind must be "client" or "server"' }
		kind = raw.kind
	}

	const gameDir = stringField(raw.gameDir, 'gameDir')
	if (gameDir.error !== undefined) return { error: gameDir.error }
	const serverTask = stringField(raw.serverTask, 'serverTask')
	if (serverTask.error !== undefined) return { error: serverTask.error }
	const serverGameDir = stringField(raw.serverGameDir, 'serverGameDir')
	if (serverGameDir.error !== undefined) return { error: serverGameDir.error }

	let windowTitle: string | boolean | undefined
	if (raw.windowTitle !== undefined) {
		if (typeof raw.windowTitle === 'boolean') windowTitle = raw.windowTitle
		else if (typeof raw.windowTitle === 'string') windowTitle = raw.windowTitle.trim()
		else return { error: 'windowTitle must be a string or boolean' }
	}

	let windowWidth: number | undefined
	if (raw.windowWidth !== undefined) {
		if (!isWindowDimension(raw.windowWidth)) return { error: 'windowWidth must be a positive integer' }
		windowWidth = raw.windowWidth
	}
	let windowHeight: number | undefined
	if (raw.windowHeight !== undefined) {
		if (!isWindowDimension(raw.windowHeight)) return { error: 'windowHeight must be a positive integer' }
		windowHeight = raw.windowHeight
	}
	if ((windowWidth === undefined) !== (windowHeight === undefined)) {
		return { error: 'windowWidth and windowHeight must be set together' }
	}
	if (windowWidth !== undefined && windowHeight !== undefined) {
		if (configKind({ kind, task: task.value, command: command.value }) === 'server') {
			return { error: 'windowWidth/windowHeight apply only to client configurations' }
		}
		if (args.some((arg) => arg === '--width' || arg.startsWith('--width='))) {
			return { error: 'use windowWidth/windowHeight or --width in args, not both' }
		}
		if (args.some((arg) => arg === '--height' || arg.startsWith('--height='))) {
			return { error: 'use windowWidth/windowHeight or --height in args, not both' }
		}
	}

	const quickPlay = validateQuickPlay(raw.quickPlay)
	if (quickPlay.error !== undefined) return { error: quickPlay.error }
	const world = validateWorld(raw.world)
	if (world.error !== undefined) return { error: world.error }

	let rconPort: number | undefined
	if (raw.rconPort !== undefined) {
		if (
			typeof raw.rconPort !== 'number' ||
			!Number.isInteger(raw.rconPort) ||
			raw.rconPort <= 0 ||
			raw.rconPort >= 65536
		) {
			return { error: 'rconPort must be an integer between 1 and 65535' }
		}
		rconPort = raw.rconPort
	}
	if (world.world !== undefined && worldNameOf(quickPlay.quickPlay) === undefined) {
		return { error: 'world needs quickPlay.singleplayer: the save to open names the save to create' }
	}

	return {
		config: {
			...(description.value ? { description: description.value } : {}),
			...(task.value ? { task: task.value } : {}),
			...(command.value ? { command: command.value } : {}),
			...(args.length ? { args } : {}),
			...(Object.keys(env).length ? { env } : {}),
			...(debug.value === true ? { debug: true } : {}),
			jdwpPort,
			...(classes.length ? { classes } : {}),
			...(kind === undefined ? {} : { kind }),
			...(rconPort === undefined ? {} : { rconPort }),
			...(offline.value === true ? { offline: true } : {}),
			...(isolatedDesktop.value === true ? { isolatedDesktop: true } : {}),
			...(serverTask.value ? { serverTask: serverTask.value } : {}),
			...(serverGameDir.value ? { serverGameDir: serverGameDir.value } : {}),
			...(showLoadWarnings.value === true ? { showLoadWarnings: true } : {}),
			...(windowTitle === undefined ? {} : { windowTitle }),
			...(windowWidth === undefined ? {} : { windowWidth }),
			...(windowHeight === undefined ? {} : { windowHeight }),
			...(gameDir.value ? { gameDir: gameDir.value } : {}),
			...(quickPlay.quickPlay === undefined ? {} : { quickPlay: quickPlay.quickPlay }),
			...(world.world === undefined ? {} : { world: world.world }),
		},
	}
}

/** The quick-play block, refusing what the client would refuse anyway. */
function validateQuickPlay(raw: unknown): { quickPlay?: QuickPlay; error?: string } {
	if (raw === undefined) return {}
	if (!isRecord(raw)) return { error: 'quickPlay must be an object' }
	for (const key of Object.keys(raw)) {
		if (key !== 'singleplayer' && key !== 'multiplayer' && key !== 'path' && key !== 'via') {
			return { error: `unknown field "quickPlay.${key}"` }
		}
	}
	const singleplayer = stringField(raw.singleplayer, 'quickPlay.singleplayer')
	if (singleplayer.error !== undefined) return { error: singleplayer.error }
	const multiplayer = stringField(raw.multiplayer, 'quickPlay.multiplayer')
	if (multiplayer.error !== undefined) return { error: multiplayer.error }
	const file = stringField(raw.path, 'quickPlay.path')
	if (file.error !== undefined) return { error: file.error }
	if (raw.via !== undefined && raw.via !== 'args' && raw.via !== 'init-script') {
		return { error: 'quickPlay.via must be "args" or "init-script"' }
	}
	if (singleplayer.value && multiplayer.value) {
		return { error: 'quickPlay: singleplayer and multiplayer are mutually exclusive' }
	}
	if (!singleplayer.value && !multiplayer.value && !file.value) return {}
	return {
		quickPlay: {
			...(singleplayer.value ? { singleplayer: singleplayer.value } : {}),
			...(multiplayer.value ? { multiplayer: multiplayer.value } : {}),
			...(file.value ? { path: file.value } : {}),
			...(raw.via === undefined ? {} : { via: raw.via as QuickPlay['via'] }),
		},
	}
}

/** The world-spec block: a template to copy and the settings a generated save gets. */
function validateWorld(raw: unknown): { world?: WorldSpec; error?: string } {
	if (raw === undefined) return {}
	if (!isRecord(raw)) return { error: 'world must be an object' }
	for (const key of Object.keys(raw)) {
		if (key !== 'from' && key !== 'gamemode' && key !== 'flat' && key !== 'seed' && key !== 'reset') {
			return { error: `unknown field "world.${key}"` }
		}
	}
	const from = stringField(raw.from, 'world.from')
	if (from.error !== undefined) return { error: from.error }
	const seed = stringField(raw.seed, 'world.seed')
	if (seed.error !== undefined) return { error: seed.error }
	const flat = booleanField(raw.flat, 'world.flat')
	if (flat.error !== undefined) return { error: flat.error }
	const reset = booleanField(raw.reset, 'world.reset')
	if (reset.error !== undefined) return { error: reset.error }
	if (raw.gamemode !== undefined && raw.gamemode !== 'creative' && raw.gamemode !== 'survival') {
		return { error: 'world.gamemode must be "creative" or "survival"' }
	}
	return {
		world: {
			...(from.value ? { from: from.value } : {}),
			...(raw.gamemode === 'survival' ? { gamemode: 'survival' as const } : {}),
			...(flat.value === false ? { flat: false } : {}),
			...(seed.value ? { seed: seed.value } : {}),
			...(reset.value === true ? { reset: true } : {}),
		},
	}
}

/** The wrapper or command line a config runs, resolved against its workspace. */
export interface Launch {
	file: string
	args: string[]
}

/** Quotes one argument for the Gradle `--args` string it becomes part of. */
function quoteArg(arg: string): string {
	return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg
}

/** How a configuration's quick-play flags reach the game. */
export function quickPlayDelivery(config: RunConfig): 'args' | 'init-script' {
	return config.quickPlay?.via ?? 'init-script'
}

/** The client's initial window flags, when both dimensions are configured. */
export function windowSizeArgs(config: RunConfig): string[] {
	if (config.windowWidth === undefined || config.windowHeight === undefined) return []
	if (configKind(config) === 'server') return []
	return ['--width', String(config.windowWidth), '--height', String(config.windowHeight)]
}

/** Every program argument a run hands its game: quick play, window size, then the configuration's own. */
export function allProgramArgs(config: RunConfig): string[] {
	return [...quickPlayArgs(config.quickPlay), ...windowSizeArgs(config), ...(config.args ?? [])]
}

/**
 * The program arguments that travel on Gradle's own command line.
 *
 * Only the `--args` delivery uses this. `--args` replaces whatever the task
 * configured, and several projects put the main class there — ModStitch's
 * DevLaunch tasks do — so appending inside the build is the default and this
 * stays empty then.
 */
export function programArgsOf(config: RunConfig): string[] {
	return quickPlayDelivery(config) === 'args' ? allProgramArgs(config) : []
}

/** Whether this platform actually launches the run on a separate desktop. */
export function usesIsolatedDesktop(
	config: Pick<RunConfig, 'isolatedDesktop'>,
	platform: NodeJS.Platform = process.platform,
): boolean {
	return platform === 'win32' && config.isolatedDesktop === true
}

/** Gradle arguments for a task config: task path, console mode, program arguments. */
export function gradleArgs(config: RunConfig, platform: NodeJS.Platform = process.platform): string[] {
	const args = [
		config.task ?? '',
		'--console=plain',
		// An isolated desktop needs the Gradle build and the game JVM it forks to
		// inherit that desktop. A shared daemon would start the game back on the
		// desktop the daemon was created on, so this run must not reuse one.
		...(usesIsolatedDesktop(config, platform) ? ['--no-daemon'] : []),
		...(config.offline === true ? ['--offline'] : []),
	]
	// `--args` carries the program's arguments as one string; keeping it one
	// element is what stops a second word from becoming a Gradle argument.
	const program = programArgsOf(config)
	if (program.length > 0) args.push(`--args=${program.map(quoteArg).join(' ')}`)
	return args
}

/** Quotes one word for a `cmd.exe` command line. */
function quoteForCmd(word: string): string {
	return /[\s]/.test(word) ? `"${word}"` : word
}

/**
 * The verbatim `cmd.exe` command line that starts one launch. A batch wrapper
 * (`gradlew.bat`) cannot be started directly on Windows, and only a single
 * command-line string keeps its `%*` forwarding whole arguments such as
 * `--args=--username Dev`.
 */
export function cmdCommandLine(launch: Launch): string {
	return [launch.file, ...launch.args].map(quoteForCmd).join(' ')
}

/**
 * The init script one run is started with: the logger's ANSI setting, the JDWP
 * agent when the run wants a debugger, the quick-play arguments when it enters
 * a world. They have to be injected inside the build — a Gradle run's own
 * command line belongs to Gradle.
 */
export function initScriptFor(config: RunConfig, extra: { jvmArgs?: readonly string[] } = {}): string | undefined {
	// A raw command is not a Gradle JavaExec, so the Gradle init script never
	// reaches its JVM.
	if (config.command) return undefined
	if (!config.task) throw new Error(`configuration ${config.id} has neither a task nor a command`)
	// A dedicated server has no title screen to skip and rejects the client's
	// flags, so quick play only ever reaches a client task — but the run's own
	// arguments belong to whichever task it launches.
	const programArgs =
		quickPlayDelivery(config) === 'args'
			? []
			: [
					...(config.kind === 'server' ? [] : quickPlayArgs(config.quickPlay)),
					...windowSizeArgs(config),
					...(config.args ?? []),
				]
	return runInitScript({
		task: config.task,
		...(config.debug === true ? { jdwpPort: config.jdwpPort ?? DEFAULT_JDWP_PORT } : {}),
		...(programArgs.length === 0 ? {} : { programArgs }),
		...(extra.jvmArgs === undefined || extra.jvmArgs.length === 0 ? {} : { extraJvmArgs: extra.jvmArgs }),
	})
}

/** Where one configuration's generated init script lives; a variant keeps a debug instance's own copy. */
export function initScriptPathOf(configId: string, variant?: string): string {
	return path.join(dataDir(), 'init', `${configId}${variant === undefined ? '' : `-${variant}`}.gradle`)
}

/** Full launch for a config, given the wrapper file the workspace provides. */
export function launchFor(config: RunConfig, wrapper: string, initScript?: string): Launch {
	if (config.command) {
		const parts = config.command.split(/\s+/)
		return { file: parts[0], args: [...parts.slice(1), ...windowSizeArgs(config), ...(config.args ?? [])] }
	}
	const args = gradleArgs(config)
	// Every Gradle run goes through the generated init script, so its JavaExec
	// receives the logger settings (and JDWP / quick-play when configured).
	args.unshift('--init-script', initScript ?? initScriptPathOf(config.id))
	return { file: wrapper, args }
}

/** Absolute class directories a config points at. */
export function classDirsOf(config: RunConfig): string[] {
	return (config.classes ?? []).map((entry) => (path.isAbsolute(entry) ? entry : path.join(config.workspace, entry)))
}

export function logPathFor(configId: string, startedAt: Date, variant?: string): string {
	const stamp = startedAt.toISOString().replace(/[:.]/g, '-')
	return path.join(logsDir(), `${configId}-${stamp}${variant === undefined ? '' : `-${variant}`}.log`)
}
