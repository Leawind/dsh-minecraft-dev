/**
 * `mc_hotswap`: redefines already-compiled classes inside a running Minecraft
 * development client or server, so a method-body change takes effect without a
 * restart. Everything outside that scope is reported, never implied.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
	changedSince,
	classFilesUnder,
	hasEnhancedRedefinition,
	hasMixinAgent,
	isGameMainClass,
	parseCommandLine,
	parseJcmdList,
	parseJdwpPort,
	parseRedefineOutput,
	reloadNotes,
} from './hotswap.ts'
import { commandLine, listProcesses, redefineClasses, resolveJava, runCommand } from './jvm.ts'
import { findRun } from './run-state.ts'
import type { ToolGate } from './activation.ts'

interface Target {
	pid: number
	main_class: string
	jdwp_port: number
	enhanced_redefinition: boolean
	mixin_agent: boolean
}

const schema = <T extends ValueSchemaSpec>(spec: T): T => spec

const OUTPUT_SCHEMA = schema({
	type: 'object',
	additionalProperties: false,
	properties: {
		compiled: {
			type: 'object',
			additionalProperties: false,
			properties: {
				command: { type: 'string', required: true },
				exit_code: { type: 'integer', required: true },
				output_tail: { type: 'string', required: true },
			},
		},
		target: {
			type: 'object',
			required: true,
			additionalProperties: false,
			properties: {
				pid: { type: 'integer', required: true },
				main_class: { type: 'string', required: true },
				jdwp_port: { type: 'integer', required: true },
				enhanced_redefinition: { type: 'boolean', required: true },
				mixin_agent: { type: 'boolean', required: true },
			},
		},
		classes: {
			type: 'array',
			required: true,
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					name: { type: 'string', required: true },
					path: { type: 'string', required: true },
				},
			},
		},
		results: {
			type: 'array',
			required: true,
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					class: { type: 'string', required: true },
					ok: { type: 'boolean', required: true },
					error: { type: 'string' },
					kind: { type: 'string' },
				},
			},
		},
		notes: { type: 'array', required: true, items: { type: 'string' } },
	},
})

function describeTarget(target: Target): string {
	const enhanced = target.enhanced_redefinition ? 'enhanced redefinition on' : 'enhanced redefinition off'
	const mixin = target.mixin_agent ? 'mixin agent present' : 'no mixin agent'
	return `pid ${target.pid} · ${target.main_class} · JDWP port ${target.jdwp_port} · ${enhanced} · ${mixin}`
}

async function resolveTarget(
	args: { port?: number; pid?: number; main_class?: string },
	java: string,
	signal?: AbortSignal,
): Promise<Target> {
	const fromCommandLine = (pid: number, output: string): Target | undefined => {
		const parsed = parseCommandLine(output)
		const port = args.port ?? parseJdwpPort(parsed.jvmArgs)
		if (!port) return undefined
		return {
			pid,
			main_class: parsed.mainClass,
			jdwp_port: port,
			enhanced_redefinition: hasEnhancedRedefinition(parsed.jvmArgs),
			mixin_agent: hasMixinAgent(parsed.jvmArgs),
		}
	}

	if (args.pid !== undefined) {
		const target = fromCommandLine(args.pid, await commandLine(args.pid, java, signal))
		if (target) return target
		throw new Error(
			`JVM ${args.pid} listens on no JDWP port, so nothing can redefine its classes. Start the game with -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005 in its run configuration's JVM arguments.`,
		)
	}

	const listing = parseJcmdList(await listProcesses(java, signal))
	const candidates = listing.filter((process) => isGameMainClass(process.mainClass, args.main_class))

	if (args.port !== undefined) {
		const target = candidates[0]
		if (!target) {
			throw new Error(
				`no running JVM looks like a Minecraft run; pass pid together with port ${args.port}, or start the game first`,
			)
		}
		const resolved = fromCommandLine(target.pid, await commandLine(target.pid, java, signal))
		if (!resolved) throw new Error(`JVM ${target.pid} (${target.mainClass}) does not listen on JDWP port ${args.port}`)
		return resolved
	}

	if (candidates.length === 0) {
		throw new Error(
			'no running Minecraft development JVM was found. jcmd sees only JVMs that are running; the game must be started before its classes can be redefined.',
		)
	}

	for (const candidate of candidates) {
		const target = fromCommandLine(candidate.pid, await commandLine(candidate.pid, java, signal))
		if (target) return target
	}
	throw new Error(
		`${candidates.length} Minecraft JVM(s) found (${candidates.map((process) => process.pid).join(', ')}) but none listens on JDWP, so nothing can be redefined. Add -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005 to the run configuration's JVM arguments and restart the game once.`,
	)
}

function tail(text: string, lines = 8): string {
	const kept = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
	return kept.slice(-lines).join('\n')
}

export function registerHotReloadTools(ctx: Context, when: ToolGate): void {
	ctx.tools.register(
		defineTool({
			name: 'mc_hotswap',
			description:
				'Redefine compiled classes in a running dev JVM over JDWP so a method body takes effect without a restart. Finds the process and its port, optionally runs your build command, reports per class. Assets, datapacks, registration, initialization and Mixin weaving still need a restart.',
			parameters: {
				classes: {
					type: 'array',
					items: { type: 'string' },
					description: 'Directories of compiled classes, typically build/classes/java/main.',
				},
				port: {
					type: 'number',
					description: 'JDWP port; omit to read it from the command line.',
				},
				pid: {
					type: 'number',
					description: 'Target JVM process id; omit to pick the game.',
				},
				main_class: {
					type: 'string',
					description: 'Exact main class, when several runs are alive.',
				},
				compile: {
					type: 'string',
					description: 'Shell command that recompiles the project first, e.g. "./gradlew :1.21.1-fabric:classes".',
				},
				since: {
					type: 'number',
					description: 'Only classes modified at or after this epoch-ms timestamp.',
				},
				dry_run: {
					type: 'boolean',
					description: 'Report the target and classes without redefining.',
				},
				java: {
					type: 'string',
					description: 'JDK java for jcmd and the JDI helper; default JAVA_HOME, then PATH.',
				},
				run: {
					type: 'string',
					description: 'Run id from mc_run start: takes its JDWP port and class directories.',
				},
			},
			isConcurrencySafe: () => false,
			output: {
				schema: OUTPUT_SCHEMA,
				render(_args, value) {
					const lines: string[] = [describeTarget(value.target)]
					if (value.compiled) {
						lines.push(`compile: ${value.compiled.command} → exit ${value.compiled.exit_code}`)
						if (value.compiled.output_tail)
							lines.push(...value.compiled.output_tail.split('\n').map((line) => `  ${line}`))
					}
					lines.push('', `classes in scope: ${value.classes.length}`)
					if (value.results.length > 0) {
						lines.push('redefinition:')
						for (const result of value.results) {
							const mark = result.ok ? 'ok  ' : 'fail'
							const reason = result.error ? ` — ${result.error}${result.kind ? ` [${result.kind}]` : ''}` : ''
							lines.push(`  ${mark} ${result.class}${reason}`)
						}
					}
					if (value.notes.length > 0) {
						lines.push('', 'notes:')
						for (const note of value.notes) lines.push(`  - ${note}`)
					}
					return [{ type: 'text', text: lines.join('\n') }]
				},
			},
			async execute(args, exec) {
				exec.signal.throwIfAborted()
				const java = resolveJava(args.java)
				const notes: string[] = []

				let compiled: { command: string; exit_code: number; output_tail: string } | undefined
				if (typeof args.compile === 'string' && args.compile.trim().length > 0) {
					const command = args.compile.trim()
					const result = await runCommand(command, exec.signal)
					compiled = { command, exit_code: result.code, output_tail: tail(result.output) }
					if (result.code !== 0) {
						return {
							...(compiled ? { compiled } : {}),
							target: { pid: 0, main_class: '', jdwp_port: 0, enhanced_redefinition: false, mixin_agent: false },
							classes: [],
							results: [],
							notes: ['编译失败，没有做任何重定义；先修好编译错误。'],
						}
					}
				}

				const requestedRun = typeof args.run === 'string' && args.run ? args.run : ''
				const runRecord = requestedRun ? findRun(requestedRun) : undefined
				if (requestedRun && !runRecord) throw new Error(`no run with id "${requestedRun}"`)

				const port = typeof args.port === 'number' ? args.port : runRecord?.jdwpPort
				if (runRecord && port === undefined)
					throw new Error(`run ${runRecord.runId} was started without debug, so it listens on no JDWP port`)

				const target = await resolveTarget(
					{
						...(port === undefined ? {} : { port }),
						...(typeof args.pid === 'number' ? { pid: args.pid } : {}),
						...(typeof args.main_class === 'string' && args.main_class.trim()
							? { main_class: args.main_class.trim() }
							: {}),
					},
					java,
					exec.signal,
				)

				const requestedClasses = Array.isArray(args.classes)
					? args.classes.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
					: []
				const targets = requestedClasses.length > 0 ? requestedClasses : (runRecord?.classes ?? [])
				if (targets.length === 0)
					throw new Error('classes is required: pass the compiled class directories of the running target')

				const all = await classFilesUnder(targets)
				const selected = changedSince(all, typeof args.since === 'number' ? args.since : undefined)
				const notesForTarget = reloadNotes({ enhanced: target.enhanced_redefinition, mixinAgent: target.mixin_agent })

				if (selected.length === 0) {
					return {
						...(compiled ? { compiled } : {}),
						target,
						classes: [],
						results: [],
						notes: [
							all.length === 0
								? `没有在给定目录下找到 .class 文件：${targets.join(', ')}。确认这是编译输出目录。`
								: '没有类满足 since 条件：先重新编译，再去掉 since 或用一个更早的时间戳。',
							...notesForTarget,
						],
					}
				}

				if (args.dry_run === true) {
					return {
						...(compiled ? { compiled } : {}),
						target,
						classes: selected.map((file) => ({ name: file.name, path: file.path })),
						results: [],
						notes: ['dry_run：没有重定义任何类。', ...notesForTarget],
					}
				}

				const run = await redefineClasses(
					java,
					target.jdwp_port,
					selected.map((file) => ({ name: file.name, path: file.path })),
					exec.signal,
				)
				const results = parseRedefineOutput(run.stdout)
				if (results.length === 0) {
					notes.unshift(
						`重定义没有返回结果（helper 退出码 ${run.code}）：${tail(`${run.stderr}\n${run.stdout}`, 5) || '无输出'}`,
					)
				}
				const failed = results.filter((result) => !result.ok)
				const structural = failed.filter((result) => result.kind === 'structural')
				if (structural.length > 0) {
					notes.push(
						`${structural.length} 个类属于结构性变更（增删字段、方法或改参数），标准 JVM 不支持重定义：要么改用 JetBrains Runtime 并加 -XX:+AllowEnhancedClassRedefinition，要么重启游戏。`,
					)
				}
				const stale = failed.filter((result) => result.kind !== 'structural')
				if (stale.length > 0) {
					notes.push(`${stale.length} 个类重定义失败（原因见上）：若提示类未加载，说明这段代码在游戏里还没被执行到。`)
				}

				return {
					...(compiled ? { compiled } : {}),
					target,
					classes: selected.map((file) => ({ name: file.name, path: file.path })),
					results,
					notes: [...notes, ...notesForTarget],
				}
			},
		}),
		{ when },
	)
}
