/**
 * Provisioning a save: reuse, copy, or have the target's own server make one.
 *
 * The plugin never writes save data. A save exists in three ways only — it is
 * already in the game directory, the configuration names one to copy, or the
 * target's dedicated server generated it (once per target, cached afterwards).
 * Everything version-specific therefore stays inside the game.
 */

import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { readReadiness } from './readiness.ts'
import { rconCommand } from './rcon.ts'
import { dataDir, launchFor, type RunConfig } from './runs.ts'
import {
	cacheKeyOf,
	cacheSave,
	cachedWorld,
	installSave,
	isSaveDir,
	serverGameDirOf,
	serverPropertiesFor,
	serverTaskOf,
	serverWorldDirs,
	settingsOf,
} from './save-gen.ts'
import { resolveGameDir, type ProvisionResult, type WorldSpec } from './world.ts'

const execFileAsync = promisify(execFile)

/** How long a generation server may take to reach its Done line. */
const GENERATION_TIMEOUT_MS = 10 * 60_000

export interface ProvisionRequest {
	workspace: string
	/** client configuration whose save is wanted */
	config: RunConfig
	/** save name quick play will open */
	name: string
}

/**
 * Make sure `saves/<name>` exists.
 *
 * The order says it all: an existing save is reused as it stands, an explicit
 * source is copied, a cached generation is copied, and only then is a server
 * started to produce one.
 */
export async function provisionWorld(request: ProvisionRequest): Promise<ProvisionResult> {
	const { workspace, config, name } = request
	const world: WorldSpec = config.world ?? {}
	const resolved = await resolveGameDir(workspace, config.gameDir ?? undefined)
	const saveDir = path.join(resolved.dir, 'saves', name)
	const notes: string[] = []

	if ((await isSaveDir(saveDir)) && world.reset !== true) {
		return { saves: saveDir, gameDir: resolved.dir, created: false, gameDirSource: resolved.source, notes }
	}

	const from = world.from?.trim() ?? ''
	if (from !== '') {
		const source = path.isAbsolute(from) ? from : path.join(resolved.dir, 'saves', from)
		if (!(await isSaveDir(source))) throw new Error(`world.from names a save that does not exist: ${source}`)
		await installSave(source, saveDir)
		notes.push(`存档从 ${source} 复制`)
		return { saves: saveDir, gameDir: resolved.dir, created: true, gameDirSource: resolved.source, notes }
	}

	const cacheDir = path.join(dataDir(), 'saves', cacheKeyOf(config.task))
	const cached = world.reset === true ? undefined : await cachedWorld(cacheDir, config.task ?? '')
	if (cached !== undefined) {
		await installSave(cached, saveDir)
		notes.push(`存档来自该目标的缓存 ${cacheDir}`)
		return { saves: saveDir, gameDir: resolved.dir, created: true, gameDirSource: resolved.source, notes }
	}

	const generated = await generateSave({ workspace, config, name, clientGameDir: resolved.dir })
	await installSave(generated.world, saveDir)
	await cacheSave(generated.world, cacheDir, { task: config.task ?? '', name, at: new Date().toISOString() })
	notes.push(...generated.notes)
	notes.push(`存档缓存在 ${cacheDir}，同一目标下次直接复制`)
	return { saves: saveDir, gameDir: resolved.dir, created: true, gameDirSource: resolved.source, notes }
}

interface GenerationRequest {
	workspace: string
	config: RunConfig
	name: string
	clientGameDir: string
}

/**
 * Start the target's dedicated server in a scratch world, wait for `Done (`, poke
 * it over RCON, stop it, and hand back the world directory it wrote.
 */
async function generateSave(request: GenerationRequest): Promise<{ world: string; notes: string[] }> {
	const { workspace, config, name, clientGameDir } = request
	const serverTask = serverTaskOf(config.task, config.serverTask)
	if (serverTask === undefined) {
		throw new Error(
			'没有可用的服务端任务来生成存档：给配置补 serverTask（例如 :1.20.1-forge:runServer），或用 world.from 指定现成存档',
		)
	}
	const serverGameDir = serverGameDirOf(workspace, clientGameDir, config.serverGameDir)
	const port = config.rconPort ?? DEFAULT_GENERATION_RCON_PORT
	const settings = settingsOf(config.world ?? {}, `dsh-gen-${name}`, port, generatePassword())
	const notes: string[] = []
	notes.push(`存档由 ${serverTask} 在 ${serverGameDir} 生成`)

	await mkdir(serverGameDir, { recursive: true })
	await writeFile(path.join(serverGameDir, 'eula.txt'), 'eula=true\n', 'utf8')
	await writeFile(path.join(serverGameDir, 'server.properties'), serverPropertiesFor(settings), 'utf8')
	// A previous generation may have left a world behind; the server would adopt it.
	await rm(path.join(serverGameDir, settings.levelName), { recursive: true, force: true })

	const logPath = path.join(dataDir(), 'logs', `generate-${cacheKeyOf(serverTask)}-${Date.now()}.log`)
	await mkdir(path.dirname(logPath), { recursive: true })
	const serverConfig: RunConfig = {
		...config,
		id: `${config.id}-generation`,
		task: serverTask,
		kind: 'server',
		gameDir: serverGameDir,
		args: [],
		quickPlay: undefined,
		world: undefined,
		debug: false,
		rconPort: port,
	}
	const child = await spawnRun(serverConfig, workspace, logPath)
	try {
		await waitForServer(child, logPath)
		notes.push(...(await probeRcon(port, settings.rconPassword)))
		await rconCommand({ port, password: settings.rconPassword, command: 'stop' }).catch(() => undefined)
		await waitForExit(child)
	} finally {
		if (child.exitCode === null) await killTree(child)
	}

	const worlds = await serverWorldDirs(serverGameDir, settings.levelName)
	if (worlds.length === 0) {
		throw new Error(`服务端跑完后 ${serverGameDir} 里没有世界目录（日志 ${logPath}）`)
	}
	notes.push(`服务端日志 ${logPath}`)
	return { world: worlds[0] as string, notes }
}

const DEFAULT_GENERATION_RCON_PORT = 25575

function generatePassword(): string {
	const bytes = new Uint8Array(12)
	for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256)
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Run a configuration, capturing the output the readiness state machine reads. */
async function spawnRun(config: RunConfig, workspace: string, logPath: string): Promise<ChildProcess> {
	const wrapper = await findGradleWrapper(workspace)
	if (wrapper === undefined) throw new Error(`no Gradle wrapper (gradlew or gradlew.bat) in ${workspace}`)
	const launch = launchFor(config, wrapper)
	const out = createWriteStream(logPath, { flags: 'a' })
	const windows = process.platform === 'win32'
	const child =
		windows && /\.(bat|cmd)$/i.test(launch.file)
			? spawn(
					process.env.ComSpec ?? 'cmd.exe',
					['/d', '/s', '/c', [launch.file, ...launch.args].map(quoteArg).join(' ')],
					{
						cwd: workspace,
						windowsHide: true,
						windowsVerbatimArguments: true,
					},
				)
			: spawn(launch.file, launch.args, { cwd: workspace, windowsHide: true })
	child.stdout?.pipe(out)
	child.stderr?.pipe(out)
	return child
}

async function findGradleWrapper(workspace: string): Promise<string | undefined> {
	for (const name of process.platform === 'win32' ? ['gradlew.bat', 'gradlew'] : ['gradlew']) {
		const candidate = path.join(workspace, name)
		try {
			const { stat } = await import('node:fs/promises')
			await stat(candidate)
			return candidate
		} catch {
			continue
		}
	}
	return undefined
}

function quoteArg(value: string): string {
	return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

/** How much of the generation log a readiness read looks at; the answer is near the end. */
const READINESS_BYTES = 512 * 1024

async function waitForServer(child: ChildProcess, logPath: string): Promise<void> {
	const deadline = Date.now() + GENERATION_TIMEOUT_MS
	while (Date.now() < deadline) {
		const readiness = readReadiness(await readLogText(logPath), 'server')
		if (readiness.serverReady) return
		if (readiness.crashed) throw new Error(`生成存档的服务端崩溃了（日志 ${logPath}）${await logTail(logPath)}`)
		if (child.exitCode !== null) {
			throw new Error(`生成存档的服务端提前退出（code ${child.exitCode}，日志 ${logPath}）${await logTail(logPath)}`)
		}
		await new Promise((resolve) => setTimeout(resolve, 1000))
	}
	throw new Error(
		`生成存档的服务端 ${GENERATION_TIMEOUT_MS / 1000}s 内没有到 Done（日志 ${logPath}）${await logTail(logPath)}`,
	)
}

/** The tail of a log file; a log that is not there yet reads as empty. */
async function readLogText(logPath: string): Promise<string> {
	const raw = await readFile(logPath).catch(() => undefined)
	if (raw === undefined) return ''
	return raw.subarray(Math.max(0, raw.length - READINESS_BYTES)).toString('utf8')
}

/**
 * The log's last few lines, quoted by an error message.
 *
 * The caller is told where the log is anyway; the lines are what usually makes
 * the reason recognisable without opening it.
 */
async function logTail(logPath: string, lines = 10): Promise<string> {
	const kept = (await readLogText(logPath))
		.split(/\r?\n/)
		.filter((line) => line.trim() !== '')
		.slice(-lines)
	return kept.length === 0 ? '' : `\n${kept.join('\n')}`
}

/** Authentication, a command round trip and a rejected password, on the live server. */
async function probeRcon(port: number, password: string): Promise<string[]> {
	const notes: string[] = []
	const answered = await rconCommand({ port, password, command: 'list' })
	notes.push(`RCON 认证与命令往返正常：${answered.responses.join(' / ')}`)
	const wrong = await rconCommand({ port, password: `${password}-wrong`, command: 'list' }).then(
		() => '意外通过',
		(error: Error) => error.message,
	)
	notes.push(`RCON 错误密码被拒绝：${wrong}`)
	return notes
}

async function waitForExit(child: ChildProcess): Promise<void> {
	if (child.exitCode !== null) return
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => resolve(), 60_000)
		child.once('exit', () => {
			clearTimeout(timer)
			resolve()
		})
	})
}

async function killTree(child: ChildProcess): Promise<void> {
	if (process.platform === 'win32' && child.pid !== undefined) {
		await execFileAsync('taskkill', ['/PID', String(child.pid), '/T', '/F']).catch(() => undefined)
		return
	}
	child.kill('SIGTERM')
}

/** The saves a game directory already holds, for suggesting a world name. */
export async function savesIn(gameDir: string): Promise<string[]> {
	const entries = await readdir(path.join(gameDir, 'saves'), { withFileTypes: true }).catch(() => [])
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
}

export type { ProvisionResult, WorldSpec }
