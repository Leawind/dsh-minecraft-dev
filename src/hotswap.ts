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
	return files.sort((left, right) => left.name.localeCompare(right.name))
}

async function collect(target: string, root: string, isRoot: boolean, files: ClassFile[]): Promise<void> {
	let info
	try {
		info = await stat(target)
	} catch {
		return
	}

	if (info.isFile()) {
		if (!target.toLowerCase().endsWith('.class')) return
		const name = isRoot ? classNameOf(target, path.dirname(target)) : classNameOf(target, root)
		if (name) files.push({ name, path: target, modified: info.mtimeMs })
		return
	}

	if (!info.isDirectory()) return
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

export type FailureKind = 'structural' | 'not-loaded' | 'other'

/** What a redefinition failure means for the developer. */
export function classifyFailure(error: string): FailureKind {
	if (/schema change|attempted to change|add\/remove|UnsupportedOperationException/i.test(error)) return 'structural'
	if (/not loaded|class not loaded|NoClassDefFound/i.test(error)) return 'not-loaded'
	return 'other'
}

export interface RedefineOutcome {
	class: string
	ok: boolean
	error?: string
	kind?: FailureKind
}

/** Reads the one-JSON-line-per-class output of the bundled helper. */
export function parseRedefineOutput(stdout: string): RedefineOutcome[] {
	const outcomes: RedefineOutcome[] = []
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim()
		if (!trimmed.startsWith('{')) continue
		let parsed: { class?: unknown; ok?: unknown; error?: unknown }
		try {
			parsed = JSON.parse(trimmed) as typeof parsed
		} catch {
			continue
		}
		if (typeof parsed.class !== 'string' || typeof parsed.ok !== 'boolean') continue
		const error = typeof parsed.error === 'string' ? parsed.error : undefined
		outcomes.push({ class: parsed.class, ok: parsed.ok, ...(error ? { error, kind: classifyFailure(error) } : {}) })
	}
	return outcomes
}

export interface TargetFacts {
	enhanced: boolean
	mixinAgent: boolean
}

/**
 * What else needs reloading or restarting, so a call never implies more than it
 * did. Class redefinition cannot touch assets, datapacks, or initialization.
 */
export function reloadNotes(target: TargetFacts): string[] {
	const notes: string[] = []
	notes.push('资源包（模型、贴图、语言文件）不在类重定义范围内：在游戏里按 F3+T，或让客户端重载资源。')
	notes.push('数据包（配方、标签、战利品表）不在类重定义范围内：在游戏里执行 /reload。')
	if (!target.enhanced) {
		notes.push(
			'目标没有 -XX:+AllowEnhancedClassRedefinition：新增或删除字段、方法、改方法参数会失败，只能重定义方法体。该参数只被 JetBrains Runtime 接受，普通 JDK 会直接拒绝启动。',
		)
	}
	if (!target.mixinAgent) {
		notes.push('目标没有 Mixin 的 -javaagent：Mixin 类重定义后不会重新应用，改 Mixin 仍需重启游戏。')
	}
	notes.push('静态初始化块、注册（方块、物品、事件）只在启动时执行一次，改了这些必须重启。')
	return notes
}
