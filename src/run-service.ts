/**
 * The operations behind the settings page and `mc_run`: reading the config
 * files a workspace stores, what they launch, and the processes this host
 * started from them. The page edits the files; the tool starts them and acts
 * on the runs. Both surfaces call the same functions, so they cannot disagree
 * about what a configuration means; neither parses a Gradle project — the task
 * and class directories arrive from the caller.
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, appendFile, readFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { parseAnsi } from './ansi.ts'
import {
	LOADER_CONFIG_FILES,
	loaderOf,
	onboardingOn,
	warningsVisible,
	withLoadWarningsOff,
	withOnboardingOff,
} from './client-config.ts'
import {
	activeRunOf,
	addRun,
	findRun,
	isAlive,
	latestRunOf,
	listRuns,
	renameConfigRuns,
	runsOf,
	setExitCode,
} from './run-state.ts'
import type { RunOrigin, RunRecord } from './run-state.ts'
import { deleteConfig, readConfig, readConfigs, renameConfig, saveConfig } from './run-store.ts'
import {
	DEFAULT_JDWP_PORT,
	classDirsOf,
	configKind,
	initScriptFor,
	initScriptPathOf,
	cmdCommandLine,
	launchFor,
	logPathFor,
	usesIsolatedDesktop,
	validateConfigFile,
	validateConfigId,
	type Launch,
	type RunConfig,
} from './runs.ts'
import { outcomeOf, readReadiness, type Outcome, type Phase, type Readiness } from './readiness.ts'
import { provisionWorld } from './provision.ts'
import { quickPlayArgs, resolveGameDir, worldNameOf, type QuickPlay } from './world.ts'
import { generateRconPassword, rconCommand, updateServerParameters, updateServerProperties } from './rcon.ts'
import {
	desktopLauncherPath,
	desktopLauncherSource,
	isolatedCommandLine,
	isolatedDesktopName,
} from './isolated-desktop.ts'
import { resolveWindowTitle, startWindowTitleWatcher } from './window-title.ts'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr: string }>

/** One stored configuration together with every process it has started. */
export interface ConfigState {
	config: RunConfig
	/** Every run of this configuration, oldest first. */
	runs: RunView[]
	/** The newest still-running run, or the newest run when all have ended. */
	run?: RunView
}

/** One started process as both surfaces report it. */
export interface RunView {
	runId: string
	configId: string
	pid: number
	/** Whether the pid still names a live process. */
	alive: boolean
	logPath: string
	startedAt: string
	/** the page or the `mc_run` tool requested this run; absent on older records */
	origin?: RunOrigin
	jdwpPort?: number
	/** client or server */
	kind: 'client' | 'server'
	/** the multiplayer environment that owns this run, when any */
	environmentId?: string
	/** the player identity a client run joined with */
	identity?: string
	/** the process's exit code once it is gone */
	exitCode?: number | null
}

/** Which run a follow-up call means: an explicit run id, or a configuration's newest running run. */
export interface RunTarget {
	run?: string
	id?: string
}

export function runView(record: RunRecord): RunView {
	return {
		runId: record.runId,
		configId: record.configId,
		pid: record.pid,
		alive: isAlive(record.pid),
		logPath: record.logPath,
		startedAt: record.startedAt,
		...(record.origin === undefined ? {} : { origin: record.origin }),
		...(record.jdwpPort === undefined ? {} : { jdwpPort: record.jdwpPort }),
		kind: record.kind,
		...(record.environmentId === undefined ? {} : { environmentId: record.environmentId }),
		...(record.identity === undefined ? {} : { identity: record.identity }),
		...(record.exitCode === undefined ? {} : { exitCode: record.exitCode }),
	}
}

/** Every configuration of a workspace, each with its runs. */
export async function configStates(workspace: string): Promise<ConfigState[]> {
	const configs = await readConfigs(workspace)
	return configs.map((config) => {
		const runs = runsOf(workspace, config.id).map(runView)
		const active = [...runs].reverse().find((run) => run.alive) ?? runs.at(-1)
		return { config, runs, ...(active === undefined ? {} : { run: active }) }
	})
}

/** Every run this host started for a workspace, oldest first. */
export function runViews(workspace: string): RunView[] {
	return listRuns()
		.filter((record) => record.workspace === workspace)
		.map(runView)
}

/** Workspaces that still have at least one live process, in record order. */
export function activeRunWorkspaces(): string[] {
	const workspaces: string[] = []
	for (const record of listRuns()) {
		if (isAlive(record.pid) && !workspaces.includes(record.workspace)) workspaces.push(record.workspace)
	}
	return workspaces
}

/** The configuration a run id or configuration id names; reads only that config's file. */
export function findConfig(workspace: string, id: string): Promise<RunConfig | undefined> {
	return readConfig(workspace, id)
}

/**
 * Validate and store one configuration.
 * @param workspace - the workspace whose file receives it.
 * @param raw - the configuration as the caller wrote it, including its id.
 * @param previousId - the id the edited configuration had before, when it changed.
 * @returns the stored configuration, or throws with the reason it cannot be stored.
 */
export async function storeConfig(workspace: string, raw: unknown, previousId?: string): Promise<RunConfig> {
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
		throw new Error('invalid config: config must be an object')
	}
	const record = raw as Record<string, unknown>
	const checkedId = validateConfigId(record['id'])
	if (checkedId.id === undefined) throw new Error(`invalid config: ${checkedId.error}`)
	const body: Record<string, unknown> = { ...record }
	delete body['id']
	const validated = validateConfigFile(body)
	if (validated.config === undefined) throw new Error(`invalid config: ${validated.error}`)
	const config: RunConfig = { ...validated.config, id: checkedId.id, workspace }
	if (previousId !== undefined && previousId !== '' && previousId !== config.id) {
		const checkedPrevious = validateConfigId(previousId)
		if (checkedPrevious.id === undefined) throw new Error(`invalid config: previous ${checkedPrevious.error}`)
		await renameConfig(workspace, checkedPrevious.id, config)
		renameConfigRuns(workspace, checkedPrevious.id, config.id)
	} else {
		await saveConfig(workspace, config)
	}
	return config
}

/** Remove one configuration; false when the workspace had none with that id. */
export function forgetConfig(workspace: string, id: string): Promise<boolean> {
	return deleteConfig(workspace, id)
}

/** The Gradle wrapper of a workspace, which a task configuration needs. */
async function findWrapper(workspace: string): Promise<string | undefined> {
	const candidates = process.platform === 'win32' ? ['gradlew.bat', 'gradlew'] : ['gradlew', 'gradlew.bat']
	for (const candidate of candidates) {
		const file = path.join(workspace, candidate)
		try {
			await access(file)
			return file
		} catch {
			continue
		}
	}
	return undefined
}

/**
 * End one run's whole tree. Windows has `taskkill /T`, which walks the parent
 * links of the process it is given; on POSIX the launch leads its own process
 * group, so a signal to the group reaches Gradle and the JVM it started — the
 * process alone would leave them.
 * @param pid - the launched process's pid, which is also its process group id on
 * POSIX, and what `taskkill` takes as the root of the tree on Windows.
 * @param force - send SIGKILL instead of SIGTERM; a no-op difference on Windows,
 * where the kill is already forceful.
 */
async function killTree(pid: number, force: boolean): Promise<void> {
	// A launch that never got a pid is recorded as 0; `kill(-0)` would signal
	// this very process group, so nothing is sent for a missing pid.
	if (!Number.isInteger(pid) || pid <= 0) return
	if (process.platform === 'win32') {
		try {
			await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 30_000, windowsHide: true })
		} catch {
			// taskkill reports failure for descendants it cannot touch (console
			// children answer "operation not supported") while still ending the
			// tree, so the caller decides by re-checking the pid instead.
		}
		return
	}
	const signal = force ? 'SIGKILL' : 'SIGTERM'
	try {
		process.kill(-pid, signal)
	} catch {
		// No group to signal (already gone, or the pid was never a leader);
		// the process itself may still be there.
		try {
			process.kill(pid, signal)
		} catch {
			// Already gone.
		}
	}
}

/** Wait for a killed process to disappear; a console child can lag by a moment. */
async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (!isAlive(pid)) return true
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
	return !isAlive(pid)
}

/** One launch as the process it becomes: the program, its arguments and its spawn options. */
export interface LaunchPlan {
	file: string
	args: string[]
	options: SpawnOptions
}

/**
 * Turn one launch into a process plan.
 *
 * A Windows batch wrapper (`gradlew.bat`) cannot be started by CreateProcess at
 * all, so it goes through `cmd.exe /c` as one verbatim command line built by
 * `cmdCommandLine`. The Host outlives every run, so a Windows launch stays in the
 * Host's hidden console rather than opening its own console window; POSIX launches
 * lead their own process group, which is what lets one signal reach Gradle and the
 * JVM it starts. Output always arrives through the pipes this plan asks for.
 * @param launch - the program and arguments a configuration resolved to.
 * @param windows - which platform's rules to apply, passed in so both paths are testable.
 * @param cwd - directory the process runs in.
 * @param env - environment of the process.
 */
export function launchPlan(launch: Launch, windows: boolean, cwd: string, env: NodeJS.ProcessEnv): LaunchPlan {
	// Windows Terminal opens a visible tab for a detached child's own console,
	// stealing focus; the Host outlives each run, so only POSIX needs a detached
	// process group for tree termination.
	const options: SpawnOptions = { cwd, env, detached: !windows, windowsHide: true, stdio: 'pipe' }
	if (windows && /\.(bat|cmd)$/i.test(launch.file)) {
		return {
			file: process.env.ComSpec ?? 'cmd.exe',
			args: ['/d', '/s', '/c', cmdCommandLine(launch)],
			options: { ...options, windowsVerbatimArguments: true },
		}
	}
	return { file: launch.file, args: launch.args, options }
}

/** Spawn one launch from its plan. */
function spawnLaunch(launch: Launch, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
	const plan = launchPlan(launch, process.platform === 'win32', cwd, env)
	return spawn(plan.file, plan.args, plan.options)
}

/** JDWP ports held by starts that have not reached `addRun` yet. */
const reservedJdwpPorts = new Set<number>()

/** Pick a debug port that no live run owns, advancing past occupied points. */
function claimJdwpPort(base: number): number {
	const occupied = new Set(reservedJdwpPorts)
	for (const run of listRuns()) {
		if (run.jdwpPort !== undefined && isAlive(run.pid)) occupied.add(run.jdwpPort)
	}
	let port = base
	while (occupied.has(port)) port += 1
	if (port >= 65536) throw new Error(`no free JDWP port from ${base} upward`)
	reservedJdwpPorts.add(port)
	return port
}

export interface StartOptions {
	/** the environment this run becomes a member of */
	environmentId?: string
	/** player identity for a client run; it becomes the launch's --username */
	identity?: string
	/** override the stored quick-play target, used when joining an environment */
	quickPlay?: QuickPlay
	/** server port to write into server.properties before the server reads it */
	serverPort?: number
	/** the environment server a client is joining, and its log position before launch */
	environmentServer?: { runId: string; logOffset: number }
}

/** Replace a stored --username option with the identity for this launch. */
export function withIdentity(args: readonly string[] | undefined, identity: string): string[] {
	const out: string[] = []
	const entries = args ?? []
	for (let index = 0; index < entries.length; index += 1) {
		const arg = entries[index] as string
		if (arg === '--username') {
			index += 1
			continue
		}
		if (arg.startsWith('--username=')) continue
		out.push(arg)
	}
	out.push('--username', identity)
	return out
}

/**
 * Start one configuration in the background, capturing its output to a log file.
 * Each call is an independent instance; the same configuration may be started
 * again while earlier runs are still alive.
 * @param workspace - the workspace the process runs in.
 * @param id - configuration id.
 * @param origin - the surface requesting the run, kept with the record.
 * @param options - environment membership, identity, and one-launch overrides.
 * @returns the started run; a debug configuration also gets its JDWP init script.
 */
export async function startConfig(
	workspace: string,
	id: string,
	origin: RunOrigin,
	options: StartOptions = {},
): Promise<RunView> {
	const config = await findConfig(workspace, id)
	if (!config) throw new Error(`no config with id "${id}" in ${workspace}`)
	const startedAt = new Date()
	const nonce = randomBytes(3).toString('hex')
	const runId = `${config.id}-${startedAt.getTime()}-${nonce}`
	const jdwpPort =
		config.debug === true && config.command === undefined
			? claimJdwpPort(config.jdwpPort ?? DEFAULT_JDWP_PORT)
			: undefined
	const args = options.identity === undefined ? config.args : withIdentity(config.args, options.identity)
	const quickPlay = options.quickPlay ?? config.quickPlay
	const kind = configKind(config)
	// Window labels are a Windows feature: the game owns its title, so the plugin
	// retitles the window from outside. A command config has no Gradle init script
	// to carry the helper's marker.
	const title =
		kind === 'client' && config.command === undefined && process.platform === 'win32'
			? await resolveWindowTitle(workspace, config, options.identity)
			: undefined
	const marker = title === undefined ? undefined : `-Ddsh.windowTitleId=${runId}`
	const launchConfig: RunConfig = {
		...config,
		...(jdwpPort === undefined ? {} : { jdwpPort }),
		...(args === undefined ? {} : { args }),
		...(quickPlay === undefined ? {} : { quickPlay }),
	}
	let scriptFile: string | undefined
	let scriptFilePerRun = false

	try {
		const isolated = usesIsolatedDesktop(config)

		const wrapper = await findWrapper(workspace)
		if (config.task && !wrapper) throw new Error(`no Gradle wrapper (gradlew or gradlew.bat) in ${workspace}`)
		// An identity, quick-play override or title marker differs per launch, so its
		// init script must too. Sharing the config's default file would let a second
		// join overwrite the arguments before the first Gradle build reads them.
		scriptFilePerRun =
			config.task !== undefined &&
			(jdwpPort !== undefined ||
				options.identity !== undefined ||
				options.quickPlay !== undefined ||
				marker !== undefined)
		const initScript = scriptFilePerRun ? initScriptPathOf(config.id, nonce) : initScriptPathOf(config.id)
		const launch = launchFor(launchConfig, wrapper ?? '', initScript)

		// Entering a world needs the save to exist first; a run that does not ask for
		// one leaves the game directory alone. An environment connection overrides
		// quick play, so its local world block must not provision a server either.
		const worldName = options.quickPlay === undefined ? worldNameOf(config.quickPlay) : undefined
		const provisioned =
			worldName !== undefined && config.world !== undefined
				? await provisionWorld({ workspace, config, name: worldName })
				: undefined

		// A server only reads server.properties at startup, so reaching it later means
		// writing the RCON settings before the world is created.
		const serverGameDir =
			kind === 'server' ? (await resolveGameDir(workspace, config.gameDir ?? undefined)).dir : undefined
		const rcon =
			serverGameDir === undefined
				? undefined
				: await enableRcon(serverGameDir, config.rconPort ?? DEFAULT_RCON_PORT, options.serverPort)

		// Forge and NeoForge put a "warning while loading mods" screen in front of the
		// title when the loader saw anything to complain about, and that screen waits
		// for a click — quick play never runs. Their client config can skip it, and it
		// is read once at startup, so it has to be written before the run.
		const clientGameDir =
			kind === 'client' ? (await resolveGameDir(workspace, config.gameDir ?? undefined)).dir : undefined
		if (clientGameDir !== undefined) {
			if (config.showLoadWarnings !== true) await suppressLoadWarnings(clientGameDir, config.task)
			// The accessibility prompt stands in front of quick play in the versions that
			// build the initial screens as a chain, and a fresh options.txt asks for it.
			await suppressOnboarding(clientGameDir)
		}

		const script = initScriptFor(launchConfig, marker === undefined ? undefined : { jvmArgs: [marker] })
		if (script !== undefined) {
			scriptFile = initScript
			await mkdir(path.dirname(scriptFile), { recursive: true })
			await writeFile(scriptFile, script, 'utf8')
		}

		const logPath = logPathFor(config.id, startedAt, nonce)
		await mkdir(path.dirname(logPath), { recursive: true })
		const stream = createWriteStream(logPath, { flags: 'a' })
		// What provisioning did goes into the run's own log: it names the server that
		// produced the save and quotes the RCON round trip that proved it ran, which is
		// the evidence a reader of this log is after.
		if (provisioned !== undefined && provisioned.notes.length > 0) {
			stream.write(provisioned.notes.map((note) => `[dsh-minecraft-dev] ${note}\n`).join(''))
		}

		const env = { ...process.env, ...(config.env ?? {}) }
		let desktop: string | undefined
		let child: ChildProcess
		if (isolated) {
			// The wrapper creates the desktop, starts the command there and waits for
			// it; this node stays its parent so the log pipes and tree kill work as
			// they do for a normal launch.
			const launcher = desktopLauncherPath()
			await mkdir(path.dirname(launcher), { recursive: true })
			await writeFile(launcher, desktopLauncherSource(), 'utf8')
			desktop = isolatedDesktopName(config.id, `${Date.now().toString(36)}-${nonce}`)
			const specPath = path.join(path.dirname(launcher), `${runId}-${randomBytes(3).toString('hex')}.json`)
			const spec = {
				desktop,
				cwd: workspace,
				commandLine: isolatedCommandLine(launch, process.env.ComSpec ?? 'cmd.exe'),
			}
			await writeFile(specPath, `${JSON.stringify(spec)}\n`, { encoding: 'utf8', mode: 0o600 })
			stream.write(`[dsh-minecraft-dev] isolated desktop: ${desktop}\n`)
			child = spawn(
				'powershell.exe',
				['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-Spec', specPath],
				{ cwd: workspace, env, detached: false, windowsHide: true, stdio: 'pipe' },
			)
		} else {
			child = spawnLaunch(launch, workspace, env)
		}
		// `end: false`: the readable side ends first when the process dies, and the
		// exit handler below still has to append the exit line to the same file.
		child.stdout?.pipe(stream, { end: false })
		child.stderr?.pipe(stream, { end: false })
		if (title !== undefined && marker !== undefined && child.pid !== undefined) {
			try {
				await startWindowTitleWatcher({ rootPid: child.pid, marker, title })
			} catch (error) {
				stream.write(
					`[dsh-minecraft-dev] window title helper failed: ${error instanceof Error ? error.message : String(error)}\n`,
				)
			}
		}
		child.on('exit', (code) => {
			setExitCode(runId, code)
			stream.write(`\n[process exited with code ${code ?? 'null'}]\n`)
			stream.end()
			if (scriptFile !== undefined && scriptFilePerRun) {
				void rm(scriptFile, { force: true }).catch(() => undefined)
			}
		})

		addRun({
			runId,
			configId: config.id,
			workspace,
			pid: child.pid ?? 0,
			startedAt: startedAt.toISOString(),
			logPath,
			origin,
			...(jdwpPort === undefined ? {} : { jdwpPort }),
			classes: classDirsOf(config),
			kind,
			...(options.environmentId === undefined ? {} : { environmentId: options.environmentId }),
			...(options.identity === undefined ? {} : { identity: options.identity }),
			...(options.environmentServer === undefined
				? {}
				: {
						environmentServerRunId: options.environmentServer.runId,
						environmentServerLogOffset: options.environmentServer.logOffset,
					}),
			...(provisioned === undefined ? {} : { gameDir: provisioned.gameDir }),
			...(desktop === undefined ? {} : { desktop }),
			...(rcon === undefined ? {} : { rcon }),
		})
		return runView(findRun(runId) as RunRecord)
	} finally {
		if (jdwpPort !== undefined) reservedJdwpPorts.delete(jdwpPort)
	}
}

/** The port a server is told to accept RCON on when its configuration does not say. */
export const DEFAULT_RCON_PORT = 25575

/**
 * Put the RCON settings into a server's `server.properties`.
 *
 * The password is generated per start and kept in memory: it is a throwaway key
 * for one process, not a setting worth remembering on disk.
 * @param gameDir - the server's game directory.
 * @param port - the port to listen on.
 */
/**
 * Switch off the loader's mod-loading warning screen for this game directory.
 *
 * Which loader it is comes from what the workspace already shows (the version
 * directory in the task path, or a config file an earlier run left behind), so
 * a Fabric project is never given a Forge config.
 */
/** Turn off the accessibility prompt so a run can reach its world unattended. */
export async function suppressOnboarding(gameDir: string): Promise<void> {
	const file = path.join(gameDir, 'options.txt')
	const existing = await readFile(file, 'utf8').catch(() => undefined)
	if (existing === undefined || !onboardingOn(existing)) return
	await writeFile(file, withOnboardingOff(existing), 'utf8')
}

export async function suppressLoadWarnings(gameDir: string, task: string | undefined): Promise<void> {
	const dir = path.join(gameDir, 'config')
	const present = await readdir(dir).catch(() => [] as string[])
	const loader = loaderOf(task, present)
	if (loader === undefined) return
	const file = path.join(dir, LOADER_CONFIG_FILES[loader])
	const existing = await readFile(file, 'utf8').catch(() => '')
	if (!warningsVisible(existing, loader)) return
	await mkdir(dir, { recursive: true })
	await writeFile(file, withLoadWarningsOff(existing, loader), 'utf8')
}

export async function enableRcon(
	gameDir: string,
	port: number,
	serverPort?: number,
): Promise<{ port: number; password: string }> {
	const file = path.join(gameDir, 'server.properties')
	const existing = await readFile(file, 'utf8').catch(() => '')
	const password = generateRconPassword()
	await mkdir(gameDir, { recursive: true })
	let next = updateServerProperties(existing, { enabled: true, port, password })
	if (serverPort !== undefined) next = updateServerParameters(next, { 'server-port': String(serverPort) })
	await writeFile(file, next, 'utf8')
	return { port, password }
}

/** The run a target names, or undefined when this host never started it. */
export function resolveRun(workspace: string, target: RunTarget): RunRecord | undefined {
	if (target.run !== undefined && target.run !== '') return findRun(target.run)
	if (target.id !== undefined && target.id !== '') {
		return activeRunOf(workspace, target.id) ?? latestRunOf(workspace, target.id)
	}
	return undefined
}

/**
 * Stop a run and keep its record, so its log stays readable until the host
 * restarts. Stopping an already-ended run is not an error. Killing works from
 * the persisted pid alone, so a run adopted after a host reload stops the same
 * way as one started in this process.
 * @param workspace - the workspace the run belongs to.
 * @param target - run id, or the configuration whose newest running run to stop.
 * @returns the run as it stands now and whether this call killed it.
 */
export async function stopConfig(workspace: string, target: RunTarget): Promise<{ run: RunView; stopped: boolean }> {
	const record = resolveRun(workspace, target)
	if (!record) throw new Error('no matching run: pass run, or id of a config that is running')
	if (!isAlive(record.pid)) return { run: runView(record), stopped: false }
	await killTree(record.pid, false)
	if (!(await waitForExit(record.pid, 5_000))) {
		// A wrapper that traps SIGTERM, or a POSIX group gone before the signal:
		// ask once more, forcibly, before reporting the run as unkillable.
		await killTree(record.pid, true)
		if (!(await waitForExit(record.pid, 2_000))) {
			throw new Error(`${record.runId} (pid ${record.pid}) is still running after a kill request`)
		}
	}
	return { run: runView(record), stopped: true }
}

/** Send one console command to a running dedicated server and record it in its log. */
export async function sendRunCommand(
	workspace: string,
	target: RunTarget,
	command: string,
): Promise<{ runId: string; command: string; responses: string[] }> {
	const cleaned = command.trim()
	if (!cleaned) throw new Error('command is required')
	const record = resolveRun(workspace, target)
	if (!record) throw new Error('no matching run: pass run, or id of a config that is running')
	if (!isAlive(record.pid)) throw new Error(`run ${record.runId} is no longer running`)
	if (record.kind !== 'server' || record.rcon === undefined) {
		throw new Error('console is only available for a running server')
	}
	const result = await rconCommand({
		port: record.rcon.port,
		password: record.rcon.password,
		command: cleaned,
	})
	const responses = result.responses.filter((response) => response !== '')
	const transcript = [`[console] > ${cleaned}`, ...responses.map((line) => `[console] ${line}`)].join('\n') + '\n'
	await appendFile(record.logPath, transcript, 'utf8')
	return { runId: record.runId, command: cleaned, responses }
}

/** How much of a log a status read looks at; a crash happens at the end anyway. */
const READINESS_BYTES = 512 * 1024

function cleanLogLine(line: string): string {
	return parseAnsi(line)
		.map((span) => span.text)
		.join('')
}

/**
 * The reason a server rejected one identity in the log slice after a client
 * started. Server-side disconnect reasons are the only place a whitelist
 * rejection appears; the client's own log stops at "Connecting to".
 */
function loginRejectionIn(log: string, identity: string): string | undefined {
	const escaped = identity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
	const disconnecting = new RegExp(`\\bDisconnecting ${escaped} \\([^)]*\\): (.+)$`)
	const lostConnection = new RegExp(`(?:^|[\\s\\]])${escaped} \\([^)]*\\) lost connection: (.+)$`)
	let reason: string | undefined
	for (const raw of log.split(/\r?\n/)) {
		const line = cleanLogLine(raw).trim()
		const match = disconnecting.exec(line) ?? lostConnection.exec(line)
		if (match?.[1] !== undefined && match[1].trim() !== '') reason = match[1].trim()
	}
	return reason
}

async function environmentLoginBlock(record: RunRecord): Promise<string | undefined> {
	if (
		record.kind !== 'client' ||
		record.identity === undefined ||
		record.environmentServerRunId === undefined ||
		record.environmentServerLogOffset === undefined
	) {
		return undefined
	}
	const server = findRun(record.environmentServerRunId)
	if (server === undefined) return undefined
	let raw: Buffer
	try {
		raw = await readFile(server.logPath)
	} catch {
		return undefined
	}
	const offset = record.environmentServerLogOffset <= raw.length ? record.environmentServerLogOffset : 0
	return loginRejectionIn(raw.subarray(offset).toString('utf8'), record.identity)
}

/** Where one run is, folded from its log. An unreadable log is simply empty. */
export async function readinessOf(record: RunRecord): Promise<Readiness> {
	let text = ''
	try {
		const raw = await readFile(record.logPath)
		text = raw.subarray(Math.max(0, raw.length - READINESS_BYTES)).toString('utf8')
	} catch {
		return { crashed: false, errorLines: 0, markers: [], serverReady: false }
	}
	return readReadiness(text, record.kind)
}

/** One run with its place in the startup sequence. */
export interface RunState {
	run: RunView
	readiness: Readiness
	outcome: Outcome
	/** the phase a caller waited for, when it asked for one */
	wanted?: Phase
}

/**
 * Report where a run is, and optionally wait until it gets there.
 *
 * A wait that times out is `incomplete`, not a failure: the client may simply be
 * slow, and a caller that treats "not yet" as "broken" reports bugs that are not
 * there. A crash is its own outcome, decided by the log rather than by the exit
 * code, because the exit code of a crashed client is also just a number.
 */
export async function runStateOf(record: RunRecord, wanted?: Phase): Promise<RunState> {
	const readiness = await readinessOf(record)
	if (readiness.blocked === undefined) {
		const blocked = await environmentLoginBlock(record)
		if (blocked !== undefined) readiness.blocked = blocked
	}
	const alive = isAlive(record.pid)
	const outcome = outcomeOf(readiness, alive, wanted, record.exitCode ?? null, record.kind)
	return { run: runView(record), readiness, outcome, ...(wanted === undefined ? {} : { wanted }) }
}

/**
 * Block until a run reaches `wanted`, crashes, exits, or the deadline passes.
 * @param record - the run to watch.
 * @param wanted - the phase to wait for.
 * @param timeoutMs - how long to wait before reporting `incomplete`.
 * @param signal - optional cancellation; an aborted wait throws.
 */
export async function waitForPhase(
	record: RunRecord,
	wanted: Phase,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<RunState> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		signal?.throwIfAborted()
		const state = await runStateOf(record, wanted)
		signal?.throwIfAborted()
		if (state.outcome !== 'running') return state
		const remaining = deadline - Date.now()
		if (remaining <= 0) return state
		const pause = Math.min(400, remaining)
		await (signal === undefined ? sleep(pause) : sleep(pause, undefined, { signal }))
	}
}

/** How much of a log a read looks at, and how a caller narrows it down. */
export interface LogQuery {
	/** how many matching lines to return, newest last */
	lines: number
	/** keep only lines containing this text (case-insensitive), or matching a /regex/ */
	filter?: string
	/** byte offset a previous call returned as its cursor: read only what is new */
	since?: number
	/** seconds to wait for new lines before returning (0 reads at once) */
	follow?: number
}

/**
 * The lines of a log worth returning: non-empty, matching the filter, newest last.
 *
 * Pure so the paging rules can be tested without a file: the caller keeps the
 * cursor, this decides what a read returns.
 */
export function selectLines(text: string, lines: number, filter?: string): string[] {
	const keep = lineFilter(filter)
	return text
		.split(/\r?\n/)
		.filter((line) => line.length > 0)
		.filter(keep)
		.slice(-Math.max(lines, 1))
}
/** A case-insensitive substring test, or a regular expression when written as /.../. */
export function lineFilter(filter: string | undefined): (line: string) => boolean {
	const pattern = filter?.trim() ?? ''
	if (pattern === '') return () => true
	const asRegex = /^\/(.*)\/([a-z]*)$/.exec(pattern)
	if (asRegex !== null) {
		const compiled = new RegExp(asRegex[1] as string, asRegex[2] as string)
		return (line) => compiled.test(line)
	}
	const needle = pattern.toLowerCase()
	return (line) => line.toLowerCase().includes(needle)
}

/**
 * Read a run's log, optionally only the part after a cursor, and optionally
 * waiting for it to grow.
 *
 * The cursor is a byte offset, so a caller that keeps it reads each line once. A
 * follow wait is bounded and returns whatever arrived: watching a client until it
 * crashes must not block a caller forever.
 */
export async function readLog(
	workspace: string,
	target: RunTarget,
	query: LogQuery,
): Promise<{ run: RunView; lines: string[]; cursor: number; matched: number }> {
	const record = resolveRun(workspace, target)
	if (!record) throw new Error('no matching run: pass run, or id of a config that was started')
	const keep = lineFilter(query.filter)
	const deadline = Date.now() + Math.min(Math.max(query.follow ?? 0, 0), 60) * 1000
	for (;;) {
		let bytes: Buffer | undefined
		try {
			bytes = await readFile(record.logPath)
		} catch {
			bytes = undefined
		}
		const cursor = bytes?.length ?? 0
		const start = Math.min(Math.max(query.since ?? 0, 0), cursor)
		const text = bytes === undefined ? '' : bytes.subarray(start).toString('utf8')
		const matched = text
			.split(/\r?\n/)
			.filter((line) => line.length > 0)
			.filter(keep)
		if (matched.length > 0 || Date.now() >= deadline) {
			return { run: runView(record), lines: matched.slice(-Math.max(query.lines, 1)), cursor, matched: matched.length }
		}
		await new Promise((resolve) => setTimeout(resolve, 300))
	}
}

/** The last `lines` non-empty lines of a run's log; an absent log reads as empty. */
export async function readLogTail(
	workspace: string,
	target: RunTarget,
	lines: number,
): Promise<{ run: RunView; lines: string[] }> {
	const { run, lines: kept } = await readLog(workspace, target, { lines })
	return { run, lines: kept }
}
