/**
 * Facts and decisions behind class redefinition. Pure functions only: the
 * process, filesystem, and network work lives in the tool layer.
 */

import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'

/** A running JVM as `jcmd -l` reports it. */
export interface JvmProcess {
	pid: number
	mainClass: string
}

/** Main classes of a Minecraft development or test run, wrapper processes excluded. */
const GAME_MAIN_CLASSES = [
	'net.minecraft.client.main.Main',
	'net.minecraft.server.Main',
	'net.fabricmc.devlaunchinjector.Main',
	'net.fabricmc.loader.impl.launch.knot.KnotClient',
	'net.fabricmc.loader.impl.launch.knot.KnotServer',
	'cpw.mods.bootstraplauncher.BootstrapLauncher',
	'net.neoforged.devlaunch.Main',
	'net.minecraftforge.bootstrap.BootstrapLauncher',
]

/** Parses the `<pid> <main class> [args]` lines of `jcmd -l`. */
export function parseJcmdList(output: string): JvmProcess[] {
	const processes: JvmProcess[] = []
	for (const line of output.split(/\r?\n/)) {
		const parts = line.trim().split(/\s+/)
		if (parts.length < 2 || !/^\d+$/.test(parts[0])) continue
		processes.push({ pid: Number(parts[0]), mainClass: parts[1] })
	}
	return processes
}

export interface CommandLine {
	jvmArgs: string
	mainClass: string
	classPath: string[]
}

/** Parses the sections `jcmd <pid> VM.command_line` prints. */
export function parseCommandLine(output: string): CommandLine {
	const jvmArgs = /^jvm_args:[ \t]*(.*)$/m.exec(output)?.[1] ?? ''
	const mainClass = /^java_command:[ \t]*(\S+)/m.exec(output)?.[1] ?? ''
	const classPathLine = /^java_class_path \(initial\):[ \t]*(.*)$/m.exec(output)?.[1] ?? ''
	const classPath = classPathLine
		.split(path.delimiter)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
	return { jvmArgs, mainClass, classPath }
}

/**
 * The JDWP port the target listens on, from `-agentlib:jdwp=...address=...`.
 * A process started without JDWP has none, and nothing can attach to it.
 */
export function parseJdwpPort(text: string): number | undefined {
	const agent = /-agentlib:jdwp=([^\s]+)/.exec(text)?.[1]
	if (!agent) return undefined
	const address = /address=([^,\s]+)/.exec(agent)?.[1]
	if (!address) return undefined
	const tail = address.includes(':') ? address.slice(address.lastIndexOf(':') + 1) : address
	const port = Number(tail)
	return Number.isInteger(port) && port > 0 ? port : undefined
}

/** Whether the target was started with the JetBrains Runtime flag. */
export function hasEnhancedRedefinition(jvmArgs: string): boolean {
	return /-XX:\+AllowEnhancedClassRedefinition\b/.test(jvmArgs)
}

/** Whether the target runs with a Mixin agent, which class redefinition needs. */
export function hasMixinAgent(jvmArgs: string): boolean {
	return /-javaagent:[^\s]*mixin[^\s]*/i.test(jvmArgs)
}

/** Whether a `java -version` banner comes from a JetBrains Runtime build. */
export function isJbr(banner: string): boolean {
	return /JetBrains Runtime|JBR/i.test(banner)
}

/** Whether the main class belongs to a Minecraft run rather than a build wrapper. */
export function isGameMainClass(mainClass: string, expected = ''): boolean {
	if (expected) return mainClass === expected
	return GAME_MAIN_CLASSES.includes(mainClass)
}

export interface ClassFile {
	name: string
	path: string
	modified: number
}

/** Every loadable class under the given directories, named as the JVM knows it. */
export async function classFilesUnder(targets: readonly string[]): Promise<ClassFile[]> {
	const files: ClassFile[] = []
	for (const target of targets) await collect(target, target, true, files)
	const sorted = files.sort((left, right) => left.name.localeCompare(right.name))
	const byName = new Map<string, string>()
	const unique: ClassFile[] = []
	for (const file of sorted) {
		const previous = byName.get(file.name)
		if (previous !== undefined && previous !== file.path) {
			throw new Error(`class "${file.name}" appears in more than one input: ${previous}, ${file.path}`)
		}
		if (previous === undefined) {
			byName.set(file.name, file.path)
			unique.push(file)
		}
	}
	return unique
}

async function collect(target: string, root: string, isRoot: boolean, files: ClassFile[]): Promise<void> {
	let info
	try {
		info = await stat(target)
	} catch (error) {
		throw new Error(`cannot read class path ${target}: ${error instanceof Error ? error.message : String(error)}`)
	}

	if (info.isFile()) {
		if (!target.toLowerCase().endsWith('.class')) return
		const name = isRoot ? classNameOf(target, path.dirname(target)) : classNameOf(target, root)
		if (name) files.push({ name, path: target, modified: info.mtimeMs })
		return
	}

	if (!info.isDirectory()) throw new Error(`class path ${target} is neither a file nor a directory`)
	for (const entry of await readdir(target, { withFileTypes: true })) {
		await collect(path.join(target, entry.name), root, false, files)
	}
}

function classNameOf(file: string, root: string): string | undefined {
	const relative = path.relative(root, file).split(path.sep).join(path.posix.sep)
	const name = relative
		.replace(/\.class$/i, '')
		.split('/')
		.join('.')
	// These are never addressable as loaded application classes.
	if (name.endsWith('module-info') || name.endsWith('package-info')) return undefined
	return name
}

/** The files worth redefining: everything, or only what changed after `sinceMs`. */
export function changedSince(files: readonly ClassFile[], sinceMs: number | undefined): ClassFile[] {
	if (sinceMs === undefined) return [...files]
	return files.filter((file) => file.modified >= sinceMs)
}

export type RedefineKind = 'structural' | 'invalid-class' | 'not-loaded' | 'ambiguous' | 'failed'

const REDEFINE_KINDS: readonly RedefineKind[] = ['structural', 'invalid-class', 'not-loaded', 'ambiguous', 'failed']

function redefineKind(value: unknown): RedefineKind {
	return typeof value === 'string' && (REDEFINE_KINDS as readonly string[]).includes(value)
		? (value as RedefineKind)
		: 'failed'
}

export interface RedefineOutcome {
	class: string
	ok: boolean
	error?: string
	kind?: RedefineKind
}

/** One failed batch from a target where per-class retry is not safe. */
export interface RedefineBatchFailure {
	kind: RedefineKind
	error: string
}

export interface RedefineReport {
	results: RedefineOutcome[]
	batch?: RedefineBatchFailure
}

/** Reads the structured JSON lines of the bundled helper. */
export function parseRedefineReport(stdout: string): RedefineReport {
	const results: RedefineOutcome[] = []
	let batch: RedefineBatchFailure | undefined
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed.startsWith('{')) continue
		let parsed: Record<string, unknown>
		try {
			parsed = JSON.parse(trimmed) as Record<string, unknown>
		} catch {
			continue
		}
		if (parsed['batch'] === true) {
			if (parsed['ok'] === false) {
				batch = {
					kind: redefineKind(parsed['kind']),
					error: typeof parsed['error'] === 'string' ? parsed['error'] : 'batch redefinition failed',
				}
			}
			continue
		}
		if (typeof parsed['class'] !== 'string' || typeof parsed['ok'] !== 'boolean') continue
		const error = typeof parsed['error'] === 'string' ? parsed['error'] : undefined
		const kind = parsed['ok'] ? undefined : redefineKind(parsed['kind'])
		results.push({
			class: parsed['class'],
			ok: parsed['ok'],
			...(kind === undefined ? {} : { kind }),
			...(error === undefined ? {} : { error }),
		})
	}
	return { results, ...(batch === undefined ? {} : { batch }) }
}

export interface TargetFacts {
	enhanced: boolean
	mixinAgent: boolean
}

/** Per-class retry is only safe on an ordinary HotSpot target. */
export function retryPerClass(target: Pick<TargetFacts, 'enhanced' | 'mixinAgent'>): boolean {
	return !target.enhanced && !target.mixinAgent
}

/**
 * What else needs reloading or restarting, so a call never implies more than it
 * did. Class redefinition cannot touch assets, datapacks, frame locals, or
 * initialization.
 */
export function reloadNotes(target: TargetFacts): string[] {
	const notes: string[] = [
		'资源包（模型、贴图、语言文件）不在类重定义范围内：在游戏里按 F3+T，或让客户端重载资源。',
		'数据包（配方、标签、战利品表）不在类重定义范围内：在游戏里执行 /reload。',
		'重定义只影响之后的新调用；已经在栈上的方法帧继续执行旧字节码。',
		'静态字段、实例字段和静态初始化不会因重定义而重置或重新执行；注册（方块、物品、事件）仍只在启动时生效。',
		'static final 编译期常量会被内联到调用方；只重定义定义类可能不生效，需要连调用方一起重定义。',
	]
	if (!target.enhanced) {
		notes.push(
			'目标没有 -XX:+AllowEnhancedClassRedefinition：新增或删除字段、方法、改方法参数会失败，只能重定义方法体。该参数只被 JetBrains Runtime 接受，普通 JDK 会直接拒绝启动。',
		)
	} else {
		notes.push(
			'目标启用了 JBR 增强重定义，但结构变更只算 best-effort：lambda 捕获变化、C2、compact headers、Mixin 等都有崩溃或挂起报告。出现异常或超时后直接重启，不要反复重试；本次失败后不会逐类重试。',
		)
	}
	if (target.mixinAgent) {
		notes.push(
			'检测到 Mixin agent：重定义时可能触发重新织入，但这条路径不保证可用，且有挂起/崩溃风险；修改 Mixin 后仍应重启。本次失败后不会逐类重试。',
		)
	} else {
		notes.push('Mixin 织入不在类重定义保证范围内；目标没有检测到 Mixin agent，修改 Mixin 后仍需重启。')
	}
	return notes
}
