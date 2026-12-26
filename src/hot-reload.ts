/**
 * `mc_hotswap`: redefines already-compiled classes inside a running Minecraft
 * development client or server, so a method-body change takes effect without a
 * restart. Everything outside that scope is reported, never implied.
 */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
	changedSince,
	classFilesUnder,
	hasEnhancedRedefinition,
	hasMixinAgent,
	parseCommandLine,
	parseJdwpPort,
	parseRedefineReport,
	reloadNotes,
	retryPerClass,
} from './hotswap.ts'
import { findGameProcess } from './game-target.ts'
import { commandLine, redefineClasses, resolveJava, runCommand } from './jvm.ts'
import { findRun, type RunRecord } from './run-state.ts'
import { workingDirectoryOf } from './services.ts'
import type { ToolGate } from './activation.ts'

interface Target {
	pid: number
	main_class: string
	jdwp_port: number
	enhanced_redefinition: boolean
	mixin_agent: boolean
}

interface Compiled {
	command: string
	cwd: string
	exit_code: number
	output_tail: string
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
				cwd: { type: 'string', required: true },
				exit_code: { type: 'integer', required: true },
				output_tail: { type: 'string', required: true },
			},
		},
		target: {
			type: 'object',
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
		batch: {
			type: 'object',
			additionalProperties: false,
			properties: {
				kind: { type: 'string', required: true },
				error: { type: 'string', required: true },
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
	request: { pid?: number; port?: number; mainClass?: string; workspace?: string },
	java: string,
	signal?: AbortSignal,
): Promise<Target> {
	const resolved = await findGameProcess(
		java,
		{
			...(request.pid === undefined ? {} : { pid: request.pid }),
			...(request.port === undefined ? {} : { jdwpPort: request.port }),
			...(request.mainClass === undefined ? {} : { mainClass: request.mainClass }),
			...(request.workspace === undefined ? {} : { workspace: request.workspace }),
		},
		signal,
	)
	let output: string
	try {
		output = await commandLine(resolved.pid, java, signal)
	} catch (error) {
		throw new Error(
			`could not read the JVM command line of pid ${resolved.pid}: ${error instanceof Error ? error.message : String(error)}`,
		)
	}
	const parsed = parseCommandLine(output)
	const mainClass = parsed.mainClass || resolved.mainClass
	const jdwpPort = parseJdwpPort(parsed.jvmArgs)
	if (jdwpPort === undefined) {
		throw new Error(
			`JVM ${resolved.pid}${mainClass === '' ? '' : ` (${mainClass})`} has no JDWP port, so nothing can redefine its classes. Start the game with -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5005 in its run configuration's JVM arguments.`,
		)
	}
	if (request.port !== undefined && jdwpPort !== request.port) {
		throw new Error(
			`JVM ${resolved.pid}${mainClass === '' ? '' : ` (${mainClass})`} listens on JDWP port ${jdwpPort}, not ${request.port}; the requested port belongs to another process or the run has ended.`,
		)
	}
	if (request.mainClass !== undefined && mainClass !== request.mainClass) {
		throw new Error(`JVM ${resolved.pid} runs ${mainClass || 'an unknown main class'}, not ${request.mainClass}.`)
	}
	return {
		pid: resolved.pid,
		main_class: mainClass,
		jdwp_port: jdwpPort,
		enhanced_redefinition: hasEnhancedRedefinition(parsed.jvmArgs),
		mixin_agent: hasMixinAgent(parsed.jvmArgs),
	}
}

function sameDirectory(left: string, right: string): boolean {
	const normalized = (value: string) => {
		const resolved = path.resolve(value)
		const trimmed = resolved.length > path.parse(resolved).root.length ? resolved.replace(/[\\/]+$/, '') : resolved
		return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
	}
	return normalized(left) === normalized(right)
}

/**
 * The directory a call runs in and resolves relative class paths against. A run
 * already carries its workspace; an explicit workspace may confirm but not
 * silently redirect the same call to another checkout.
 */
function effectiveWorkspace(
	explicitInput: string | undefined,
	runRecord: RunRecord | undefined,
	defaultWorkspace: string | undefined,
): string | undefined {
	const explicit = explicitInput?.trim() ?? ''
	if (explicit !== '' && !path.isAbsolute(explicit)) throw new Error('workspace must be an absolute path')
	if (explicit !== '' && runRecord !== undefined && !sameDirectory(explicit, runRecord.workspace)) {
		throw new Error(`workspace ${explicit} does not match run ${runRecord.runId}'s workspace ${runRecord.workspace}`)
	}
	if (explicit !== '') return explicit
	if (runRecord !== undefined) return runRecord.workspace
	return defaultWorkspace
}

function tail(text: string, lines = 8): string {
	const kept = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
	return kept.slice(-lines).join('\n')
}

export function registerHotReloadTools(ctx: Context, defaultWorkspace: string | undefined, when: ToolGate): void {
	ctx.tools.register(
		defineTool({
			name: 'mc_hotswap',
			description:
				'Redefine loaded classes over JDWP so method-body changes take effect for new calls. Optionally compile first, then report per class. Resources, datapacks, registration, static initialization and Mixin weaving still need a restart.',
			parameters: {
				classes: {
					type: 'array',
					items: { type: 'string' },
					description: 'Compiled class directories; relative paths use workspace.',
				},
				port: {
					type: 'number',
					description: 'JDWP port selector.',
				},
				pid: {
					type: 'number',
					description: 'JVM process id selector.',
				},
				main_class: {
					type: 'string',
					description: 'Exact main class filter.',
				},
				compile: {
					type: 'string',
					description: 'Build command run in workspace before redefining.',
				},
				workspace: {
					type: 'string',
					description: 'Absolute workspace for compile and relative classes; defaults to the session workspace.',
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
					description: 'JDK java for jcmd and the helper; default JAVA_HOME, then PATH.',
				},
				run: {
					type: 'string',
					description: 'Run id from mc_run; uses its JDWP port and classes.',
				},
			},
			isConcurrencySafe: () => false,
			output: {
				schema: OUTPUT_SCHEMA,
				render(_args, value) {
					const lines: string[] = value.target === undefined ? [] : [describeTarget(value.target)]
					if (value.compiled) {
						lines.push(`compile (${value.compiled.cwd}): ${value.compiled.command} → exit ${value.compiled.exit_code}`)
						if (value.compiled.output_tail)
							lines.push(...value.compiled.output_tail.split('\n').map((line) => `  ${line}`))
					}
					lines.push('', `classes in scope: ${value.classes.length}`)
					if (value.results.length > 0 || value.batch !== undefined) {
						lines.push('redefinition:')
						for (const result of value.results) {
							const mark = result.ok ? 'ok  ' : result.kind === 'not-loaded' ? 'skip' : 'fail'
							const reason = result.error ? ` — ${result.error}${result.kind ? ` [${result.kind}]` : ''}` : ''
							lines.push(`  ${mark} ${result.class}${reason}`)
						}
						if (value.batch !== undefined) {
							lines.push(`  batch fail — ${value.batch.error} [${value.batch.kind}]`)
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

				const requestedRun = typeof args.run === 'string' && args.run.trim() !== '' ? args.run.trim() : ''
				const runRecord = requestedRun ? findRun(requestedRun) : undefined
				if (requestedRun && !runRecord) throw new Error(`no run with id "${requestedRun}"`)
				if (
					runRecord !== undefined &&
					(args.pid !== undefined ||
						args.port !== undefined ||
						(typeof args.main_class === 'string' && args.main_class.trim() !== ''))
				) {
					throw new Error('run cannot be combined with pid, port or main_class')
				}
				if (runRecord !== undefined && runRecord.jdwpPort === undefined) {
					throw new Error(`run ${runRecord.runId} was started without debug, so it listens on no JDWP port`)
				}

				const workspace = effectiveWorkspace(
					typeof args.workspace === 'string' ? args.workspace : undefined,
					runRecord,
					workingDirectoryOf(ctx, exec.agent) ?? defaultWorkspace,
				)

				const command = typeof args.compile === 'string' ? args.compile.trim() : ''
				let compiled: Compiled | undefined
				if (command !== '') {
					if (workspace === undefined) {
						throw new Error('compile needs a workspace: pass workspace or use a run/session workspace')
					}
					const result = await runCommand(command, { cwd: workspace, signal: exec.signal })
					compiled = { command, cwd: workspace, exit_code: result.code, output_tail: tail(result.output) }
					if (result.code !== 0) {
						return {
							compiled,
							classes: [],
							results: [],
							notes: [
								result.timedOut
									? '编译超时，没有做任何重定义；检查构建进程和命令后重试。'
									: '编译失败，没有做任何重定义；先修好编译错误。',
							],
						}
					}
				}
				const port = runRecord?.jdwpPort ?? (typeof args.port === 'number' ? args.port : undefined)

				const target = await resolveTarget(
					{
						...(port === undefined ? {} : { port }),
						...(typeof args.pid === 'number' ? { pid: args.pid } : {}),
						...(typeof args.main_class === 'string' && args.main_class.trim()
							? { mainClass: args.main_class.trim() }
							: {}),
						...(workspace === undefined ? {} : { workspace }),
					},
					java,
					exec.signal,
				)

				const requestedClasses = Array.isArray(args.classes)
					? args.classes.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
					: []
				const rawTargets = requestedClasses.length > 0 ? requestedClasses : (runRecord?.classes ?? [])
				if (rawTargets.length === 0)
					throw new Error('classes is required: pass the compiled class directories of the running target')
				const targets = rawTargets.map((entry) => {
					if (path.isAbsolute(entry)) return entry
					if (workspace === undefined) {
						throw new Error(`class path "${entry}" is relative but no workspace is known; pass workspace`)
					}
					return path.resolve(workspace, entry)
				})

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
					{
						retry: retryPerClass({ enhanced: target.enhanced_redefinition, mixinAgent: target.mixin_agent }),
						signal: exec.signal,
					},
				)
				const report = parseRedefineReport(run.stdout)
				const results = report.results
				const batch = report.batch
				if (run.timedOut) {
					notes.unshift('重定义超时：目标 JVM 可能已挂起或仍在处理；不要自动重试，先检查游戏状态，必要时停止后重启。')
				}
				if (results.length === 0 && batch === undefined) {
					notes.unshift(
						`重定义没有返回结果（helper 退出码 ${run.code}）：${tail(`${run.stderr}\n${run.stdout}`, 5) || '无输出'}`,
					)
				}
				const skipped = results.filter((result) => result.kind === 'not-loaded')
				if (skipped.length > 0) {
					notes.push(
						`${skipped.length} 个类尚未加载，没有执行重定义；首次使用时会加载新字节，触发对应代码路径后再调用即可。`,
					)
				}
				const failed = results.filter((result) => !result.ok && result.kind !== 'not-loaded')
				const structural = failed.filter((result) => result.kind === 'structural')
				if (structural.length > 0 && !target.enhanced_redefinition) {
					notes.push(
						`${structural.length} 个类属于结构性变更（增删字段、方法或改参数），标准 JVM 不支持重定义：要么改用 JetBrains Runtime 并加 -XX:+AllowEnhancedClassRedefinition，要么重启游戏。`,
					)
				} else if (structural.length > 0) {
					notes.push(`${structural.length} 个类在 JBR 增强模式下仍被拒绝；增强重定义只是 best-effort，重启游戏更可靠。`)
				}
				const invalid = failed.filter((result) => result.kind === 'invalid-class')
				if (invalid.length > 0) {
					notes.push(
						`${invalid.length} 个类的类文件无法被 JVM 接受（格式、校验或版本不匹配）；检查编译输出和类路径，必要时重启。`,
					)
				}
				const ambiguous = failed.filter((result) => result.kind === 'ambiguous')
				if (ambiguous.length > 0) {
					notes.push(`${ambiguous.length} 个类被多个类加载器持有；不能安全地选择重定义目标，重启游戏并收窄类路径。`)
				}
				const otherFailed = failed.filter(
					(result) => result.kind !== 'structural' && result.kind !== 'invalid-class' && result.kind !== 'ambiguous',
				)
				if (otherFailed.length > 0) notes.push(`${otherFailed.length} 个类重定义失败，原因见上。`)
				if (batch !== undefined) {
					notes.push(
						'批次重定义失败；目标启用了 JBR 增强重定义或带 Mixin agent，本次没有逐类重试。可能还没有应用任何类，按上面的失败原因处理后重启更稳。',
					)
				}

				return {
					...(compiled === undefined ? {} : { compiled }),
					target,
					classes: selected.map((file) => ({ name: file.name, path: file.path })),
					results,
					...(batch === undefined ? {} : { batch }),
					notes: [...notes, ...notesForTarget],
				}
			},
		}),
		{ when },
	)
}
