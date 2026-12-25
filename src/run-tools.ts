/**
 * `mc_run`: the processes a workspace's run configurations start, and the game
 * side of those runs. Configurations are files the agent writes and edits
 * directly under `.dsh/minecraft-dev/runs/<id>.json`; this tool never guesses a
 * task or a class directory and never edits configs. A start injects JDWP
 * through a Gradle init script so the redefinition tool can attach afterwards.
 * The work itself lives in `run-service.ts` and `run-watch.ts`; the settings
 * page calls the former too.
 */

import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
	findConfig,
	readLog,
	readinessOf,
	resolveRun,
	runStateOf,
	runView,
	runViews,
	startConfig,
	stopConfig,
	waitForPhase,
	type RunView,
} from './run-service.ts'
import { findRun } from './run-state.ts'
import { isAlive } from './run-state.ts'
import type { RunRecord } from './run-state.ts'
import { readEnvironment } from './environments.ts'
import { environmentView, ensureEnvironmentServer, joinEnvironment, stopEnvironment } from './environment-service.ts'
import type { Phase } from './readiness.ts'
import { WATCH_PHASES, registerRunWatches, watchJobRegistry, watchTargetsOf } from './run-watch.ts'
import { dataDir, usesIsolatedDesktop } from './runs.ts'
import { captureWindow, chooseShotChannel, readCapture, type ShotChannel } from './capture.ts'
import { rconCommand } from './rcon.ts'
import { execInGame, commandInGame } from './exec-service.ts'
import { tailOf } from './exec.ts'
import type { ToolGate } from './activation.ts'
import { captureInGame } from './game-shot.ts'
import { attachShotImage, prepareShotImage } from './shot-image.ts'

const schema = <T extends ValueSchemaSpec>(spec: T): T => spec

/** The phase a `wait` argument names; `ready` is how a dedicated server reports it. */
function phaseOf(wait: unknown): Phase | undefined {
	if (typeof wait !== 'string' || wait === '') return undefined
	if (wait === 'ready' || wait === 'connected') return 'in-world'
	const phases: readonly string[] = ['window', 'title', 'loading-world', 'in-world']
	return phases.includes(wait) ? (wait as Phase) : undefined
}

/** The failure step in the words a caller can act on. */
const STAGES: Record<string, string> = {
	target: '找目标进程',
	agent: '构建 agent',
	attach: 'attach 到游戏 JVM',
	channel: '控制通道',
	server: '找服务端',
	compile: '编译片段',
	command: '执行命令',
	exec: '执行片段',
	timeout: '等待结果',
	done: '完成',
}

/** One run as the tool reports it, including where it got to in the startup sequence. */
function runRowOf(state: Awaited<ReturnType<typeof runStateOf>>) {
	const { run, readiness } = state
	return {
		run_id: run.runId,
		config_id: run.configId,
		pid: run.pid,
		alive: run.alive,
		log_path: run.logPath,
		started_at: run.startedAt,
		...(run.origin === undefined ? {} : { origin: run.origin }),
		kind: run.kind,
		...(run.environmentId === undefined ? {} : { environment_id: run.environmentId }),
		...(run.identity === undefined ? {} : { identity: run.identity }),
		...(run.jdwpPort === undefined ? {} : { jdwp_port: run.jdwpPort }),
		...(readiness.phase === undefined ? {} : { phase: readiness.phase }),
		outcome: state.outcome,
		crashed: readiness.crashed,
		...(readiness.crashReport === undefined ? {} : { crash_report: readiness.crashReport }),
		error_lines: readiness.errorLines,
		...(run.exitCode === undefined || run.exitCode === null ? {} : { exit_code: run.exitCode }),
	}
}

/** The environment's current server and one newest run per known identity. */
async function environmentRecords(workspace: string, id: string): Promise<RunRecord[]> {
	const environment = await readEnvironment(workspace, id)
	if (environment === undefined) throw new Error(`no environment with id "${id}" in ${workspace}`)
	const view = await environmentView(workspace, environment)
	const runs = [view.server, ...view.clients.map((client) => client.run)].filter(
		(run): run is RunView => run !== undefined,
	)
	return runs.map((run) => findRun(run.runId)).filter((record): record is RunRecord => record !== undefined)
}

/** The launch response's minimal run, including environment membership. */
function startedRun(run: Awaited<ReturnType<typeof startConfig>>) {
	return {
		run_id: run.runId,
		config_id: run.configId,
		pid: run.pid,
		log_path: run.logPath,
		started_at: run.startedAt,
		...(run.origin === undefined ? {} : { origin: run.origin }),
		...(run.jdwpPort === undefined ? {} : { jdwp_port: run.jdwpPort }),
	}
}

/** What the progress phases are called in the notes a caller reads. */
const PHASE_TEXT: Record<Phase, string> = {
	launching: '正在启动',
	window: '窗口已创建',
	title: '标题画面',
	'loading-world': '正在加载世界',
	'in-world': '已进入世界',
}

/** One sentence a caller can act on, in the vocabulary of the outcome. */
function describeOutcome(outcome: string, wanted: Phase, reached: Phase | undefined, seconds: number): string {
	const where = reached === undefined ? '还没有任何进展标记' : `${PHASE_TEXT[reached]} [${reached}]`
	if (outcome === 'ready') return `已就绪：${where}（等到 ${wanted}）`
	if (outcome === 'failed') return `失败：${where}；日志里有崩溃报告，这不是正常退出`
	if (outcome === 'incomplete')
		return `未完成：${seconds}s 内没等到 ${wanted}，最后 ${where}。进程还在，可继续用 status 跟进——这不等于失败`
	if (outcome === 'completed') return `进程已正常退出（${where}），没有等到 ${wanted}`
	return `仍在启动：${where}，等待 ${wanted}`
}

const OUTPUT_SCHEMA = schema({
	type: 'object',
	additionalProperties: false,
	properties: {
		action: { type: 'string', required: true },
		workspace: { type: 'string', required: true },
		run: {
			type: 'object',
			additionalProperties: false,
			properties: {
				run_id: { type: 'string', required: true },
				config_id: { type: 'string', required: true },
				pid: { type: 'integer', required: true },
				log_path: { type: 'string', required: true },
				started_at: { type: 'string', required: true },
				origin: { type: 'string', enum: ['agent', 'ui'] },
				jdwp_port: { type: 'integer' },
			},
		},
		runs: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					run_id: { type: 'string', required: true },
					config_id: { type: 'string', required: true },
					pid: { type: 'integer', required: true },
					alive: { type: 'boolean', required: true },
					log_path: { type: 'string', required: true },
					started_at: { type: 'string', required: true },
					origin: { type: 'string', enum: ['agent', 'ui'] },
					jdwp_port: { type: 'integer' },
					kind: { type: 'string', required: true },
					environment_id: { type: 'string' },
					identity: { type: 'string' },
					phase: { type: 'string' },
					outcome: { type: 'string', required: true },
					crashed: { type: 'boolean', required: true },
					crash_report: { type: 'string' },
					error_lines: { type: 'integer', required: true },
					exit_code: { type: 'integer' },
				},
			},
		},
		logs: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				properties: {
					run_id: { type: 'string', required: true },
					lines: { type: 'array', items: { type: 'string' }, required: true },
					cursor: { type: 'integer', required: true },
					matched: { type: 'integer', required: true },
				},
			},
		},
		cmd: {
			type: 'object',
			additionalProperties: false,
			properties: {
				run_id: { type: 'string', required: true },
				command: { type: 'string', required: true },
				responses: { type: 'array', items: { type: 'string' }, required: true },
				via: { type: 'string', required: true },
				ok: { type: 'boolean', required: true },
				stage: { type: 'string' },
			},
		},
		shot: {
			type: 'object',
			additionalProperties: false,
			properties: {
				path: { type: 'string', required: true },
				channel: { type: 'string', required: true, enum: ['window', 'print-window', 'screen', 'game'] },
				backend: { type: 'string', required: true },
				width: { type: 'integer', required: true },
				height: { type: 'integer', required: true },
				pid: { type: 'integer', required: true },
				attachment: {
					type: 'object',
					additionalProperties: false,
					required: true,
					properties: {
						attachment_id: { type: 'string', required: true },
						media_type: {
							type: 'string',
							required: true,
							enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
						},
						bytes: { type: 'integer', required: true },
						width: { type: 'integer', required: true },
						height: { type: 'integer', required: true },
						original_width: { type: 'integer' },
						original_height: { type: 'integer' },
					},
				},
			},
		},
		exec: {
			type: 'object',
			additionalProperties: false,
			properties: {
				attached_pid: { type: 'integer', required: true },
				side: { type: 'string', required: true },
				ok: { type: 'boolean', required: true },
				stage: { type: 'string', required: true },
				result: { type: 'string', required: true },
				thread: { type: 'string' },
				after_ms: { type: 'integer' },
				waited_ms: { type: 'integer' },
				agent_jar: { type: 'string' },
				agent_built: { type: 'boolean' },
			},
		},
		notes: { type: 'array', required: true, items: { type: 'string' } },
	},
})

export function registerRunTools(ctx: Context, defaultWorkspace: string | undefined, when: ToolGate): void {
	const fallback = defaultWorkspace ?? ''

	ctx.tools.register(
		defineTool({
			name: 'mc_run',
			description: [
				"A workspace's Minecraft run configs and game processes. Configs: `.dsh/minecraft-dev/runs/<id>.json` (file stem = id), edited with file tools; this tool never inspects the project (call `gradlew tasks`). Environments: `.dsh/minecraft-dev/environments/<id>.json` (server/client/address); start/identity/stop/status manage them. `start` repeats; target a run by id.",
				'status.outcome: running | ready | incomplete | failed | completed. `exec` attaches via JDK Attach; `shot` returns an image. `watch` starts async phase jobs and returns immediately; `wait` blocks for one phase. ConfigFile, EnvironmentFile, RunContext and phases: `minecraft-dev-tools` skill.',
			].join(String.fromCharCode(10)),
			parameters: {
				action: {
					type: 'string',
					required: true,
					enum: ['start', 'stop', 'status', 'logs', 'shot', 'cmd', 'exec', 'watch'],
					description: 'Read: status/logs/shot/cmd/exec. Run: start/stop. Async: watch.',
				},
				workspace: {
					type: 'string',
					description: 'Absolute; defaults to the session workspace.',
				},
				id: {
					type: 'string',
					description: 'Config file stem.',
				},
				environment: {
					type: 'string',
					description: 'Environment id (start/stop/status).',
				},
				identity: {
					type: 'string',
					description: 'Player identity: start joins, stop leaves. Same name is the same player.',
				},
				pid: {
					type: 'number',
					description: 'exec: target game JVM. shot: a process whose window or JVM to capture.',
				},
				channel: {
					type: 'string',
					enum: ['auto', 'window', 'print-window', 'screen', 'game'],
					description:
						'shot: auto = game for client runs/non-Windows else window; game = Screenshot.grab (needs client + JDK); window = PrintWindow then screen; print-window / screen force one (Windows only).',
				},
				side: {
					type: 'string',
					enum: ['client', 'server'],
					description: 'exec: which side to run on; defaults to the run kind.',
				},
				code: {
					type: 'string',
					description: 'exec: a Java body with imports above it; runs as `static Object run(RunContext ctx)`.',
				},
				thread: {
					type: 'string',
					enum: ['game', 'background'],
					description:
						'exec: run on the game thread (default) or on the channel thread, which leaves the game unblocked.',
				},
				afterMs: {
					type: 'number',
					description: 'exec: wait this many milliseconds before running, to skip a transition.',
				},
				run: {
					type: 'string',
					description: 'Run id from start.',
				},
				lines: { type: 'number', description: 'logs: lines to return (80, max 2000).' },
				filter: {
					type: 'string',
					description: 'logs: text or /regex/ a line must match.',
				},
				since: {
					type: 'integer',
					description: 'logs: cursor from a previous call; new lines only.',
				},
				path: {
					type: 'string',
					description: 'shot: absolute PNG path.',
				},
				command: {
					type: 'string',
					description: 'cmd: server command, no leading slash. RCON when the run has an endpoint, else the channel.',
				},
				follow: {
					type: 'number',
					description: 'logs: seconds to wait for new lines (0-60).',
				},
				wait: {
					type: 'string',
					enum: ['window', 'title', 'loading-world', 'in-world', 'ready', 'connected'],
					description:
						'start: window = window created; title = main menu; loading-world = loading save/server; connected/in-world = player in world; ready = server up. Omit to return after launch.',
				},
				phases: {
					type: 'array',
					items: { type: 'string', enum: [...WATCH_PHASES] },
					description:
						'watch: phases, one background job each; client window/title/loading-world/in-world (connected alias); server ready.',
				},
				timeout: {
					type: 'number',
					description: 'wait: seconds (240); watch: seconds per phase (240); exec / shot: deadline (30, max 600).',
				},
			},
			isConcurrencySafe: () => false,
			output: {
				schema: OUTPUT_SCHEMA,
				render(_args, value) {
					const lines = [`${value.action} · ${value.workspace}`]
					if (value.run) {
						lines.push(
							`  ${value.action === 'watch' ? 'watching' : 'started'} ${value.run.run_id} · pid ${value.run.pid}${value.run.jdwp_port ? ` · JDWP ${value.run.jdwp_port}` : ''}`,
						)
						lines.push(`  log: ${value.run.log_path}`)
					}
					if (value.runs) {
						for (const run of value.runs) {
							const where = run.phase === undefined ? run.outcome : `${run.phase} · ${run.outcome}`
							const ending = run.alive ? 'alive' : `exited${run.exit_code === undefined ? '' : ` (${run.exit_code})`}`
							const member = run.environment_id
								? ` · ${run.environment_id}${run.identity ? `/${run.identity}` : ''}`
								: ''
							lines.push(`  ${run.run_id} · pid ${run.pid}${member} · ${where} · ${ending}`)
							if (run.crash_report !== undefined) lines.push(`    crash report: ${run.crash_report}`)
							if (run.error_lines > 0) lines.push(`    ${run.error_lines} ERROR line(s)`)
						}
					}
					if (value.logs) {
						for (const entry of value.logs) {
							lines.push('', `logs ${entry.run_id}:`)
							for (const line of entry.lines) lines.push(`  ${line}`)
						}
					}
					if (value.cmd) {
						const status = value.cmd.ok ? 'ok' : `failed (${value.cmd.stage})`
						lines.push('', `cmd · ${value.cmd.run_id} · ${value.cmd.command} · via ${value.cmd.via} · ${status}`)
						for (const response of value.cmd.responses) lines.push(`  ${response}`)
					}
					if (value.exec) {
						const status = value.exec.ok ? 'ok' : 'failed'
						const where = value.exec.thread === undefined ? '' : ` · ${value.exec.thread} thread`
						const waited =
							value.exec.after_ms === undefined ? '' : ` · waited ${value.exec.waited_ms ?? value.exec.after_ms}ms`
						lines.push(
							'',
							`exec · pid ${value.exec.attached_pid} · ${value.exec.side} · ${status} (${value.exec.stage})${where}${waited}`,
						)
						for (const line of value.exec.result.trim().split(/\r?\n/)) {
							if (line !== '') lines.push(`  ${line}`)
						}
					}
					if (value.shot) {
						const shot = value.shot
						lines.push(
							'',
							`shot · ${shot.channel} · ${shot.backend} · ${shot.width}x${shot.height} · pid ${shot.pid}`,
							`  file: ${shot.path}`,
						)
						const image = shot.attachment
						const scaled =
							image.original_width === undefined || image.original_height === undefined
								? ''
								: ` (downscaled from ${image.original_width}x${image.original_height})`
						lines.push(`  image: ${image.media_type} ${image.width}x${image.height}${scaled}, ${image.bytes} bytes`)
					}
					if (value.notes.length > 0) {
						lines.push('', 'notes:')
						for (const note of value.notes) lines.push(`  - ${note}`)
					}
					const blocks: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: lines.join('\n') }]
					if (value.shot) {
						const image = value.shot.attachment
						blocks.push({
							type: 'image',
							attachment: {
								attachmentId: image.attachment_id as never,
								mediaType: image.media_type,
								bytes: image.bytes,
								width: image.width,
								height: image.height,
								...(image.original_width === undefined || image.original_height === undefined
									? {}
									: {
											originalDimensions: {
												width: image.original_width,
												height: image.original_height,
											},
										}),
							},
						} as never)
					}
					return blocks
				},
			},
			async execute(args, exec) {
				exec.signal.throwIfAborted()
				const workspace = (typeof args.workspace === 'string' && args.workspace.trim()) || fallback
				if (!workspace) {
					throw new Error(
						'workspace is required: pass the absolute workspace path, or run from a session with a working directory',
					)
				}
				if (!path.isAbsolute(workspace)) throw new Error('workspace must be an absolute path')
				const action = String(args.action)
				if (action !== 'watch' && args.phases !== undefined) {
					throw new Error('phases applies only to watch; call start without wait, then watch')
				}
				if (action === 'watch' && args.wait !== undefined) {
					throw new Error('watch uses phases, not wait')
				}
				const notes: string[] = []
				const environmentId =
					typeof args.environment === 'string' && args.environment.trim() !== '' ? args.environment.trim() : undefined
				const identity =
					typeof args.identity === 'string' && args.identity.trim() !== '' ? args.identity.trim() : undefined
				const seconds = Math.min(Math.max(Number.isFinite(args.timeout) ? Number(args.timeout) : 240, 5), 1800)
				if (identity !== undefined && environmentId === undefined) {
					throw new Error('identity requires environment')
				}

				if (action === 'status') {
					const wanted = phaseOf(args.wait)
					const records =
						environmentId === undefined
							? runViews(workspace)
									.map((view) => findRun(view.runId))
									.filter((record): record is NonNullable<typeof record> => record !== undefined)
							: await environmentRecords(workspace, environmentId)
					const states = await Promise.all(records.map((record) => runStateOf(record, wanted)))
					if (states.length === 0) {
						notes.push(
							environmentId === undefined
								? '这个工作区没有记录到运行；日志路径在上次 start 的返回里。'
								: `环境 ${environmentId} 没有记录到运行。`,
						)
					}
					for (const state of states) {
						if (state.readiness.crashReport !== undefined) notes.push(`崩溃报告：${state.readiness.crashReport}`)
					}
					if (environmentId !== undefined) {
						const environment = await readEnvironment(workspace, environmentId)
						if (environment !== undefined) {
							const view = await environmentView(workspace, environment)
							if (view.clients.length > 0) {
								notes.push(`玩家身份：${view.clients.map((client) => client.identity).join(', ')}`)
							}
						}
					}
					return { action, workspace, runs: states.map(runRowOf), notes }
				}

				if (action === 'watch') {
					const target = {
						...(typeof args.run === 'string' && args.run !== '' ? { run: args.run } : {}),
						...(typeof args.id === 'string' && args.id !== '' ? { id: args.id } : {}),
					}
					if (target.run === undefined && target.id === undefined) {
						throw new Error('watch requires run or id of an existing run')
					}
					const record = resolveRun(workspace, target)
					if (record === undefined) throw new Error('no matching run: pass run, or the id of a started config')
					if (!Array.isArray(args.phases) || args.phases.length === 0) {
						throw new Error('phases is required for watch')
					}
					const targets = watchTargetsOf(record.kind, args.phases)
					const owner = exec.agent?.id
					if (owner === undefined) {
						throw new Error('watch requires a calling agent: phase notifications are delivered as background jobs')
					}
					const registry = watchJobRegistry(ctx)
					if (registry === undefined) {
						throw new Error('watch requires the DSH background job runtime (dsh-jobs-local and dsh-tool-jobs)')
					}
					const toolCall =
						typeof exec.callId === 'string' &&
						exec.callId !== '' &&
						typeof exec.rootCallId === 'string' &&
						exec.rootCallId !== ''
							? { callId: exec.callId, rootCallId: exec.rootCallId }
							: undefined
					const watches = registerRunWatches({
						registry,
						owner,
						...(toolCall === undefined ? {} : { toolCall }),
						record,
						targets,
						timeoutMs: seconds * 1000,
					})
					for (const watch of watches) notes.push(`阶段 ${watch.phase}：后台任务 ${watch.jobId}`)
					notes.push('阶段到达、超时或进程结束时会通过后台任务通知；可用 job_kill 取消。')
					return { action, workspace, run: startedRun(runView(record)), notes }
				}

				if (action === 'start' && environmentId !== undefined) {
					if (typeof args.id === 'string' && args.id !== '')
						throw new Error('use either environment or id for start, not both')
					const environment = await readEnvironment(workspace, environmentId)
					if (environment === undefined) throw new Error(`no environment with id "${environmentId}" in ${workspace}`)
					const wanted = phaseOf(args.wait)
					if (identity === undefined) {
						if (wanted === 'window' || wanted === 'title' || wanted === 'loading-world') {
							throw new Error('without an identity, wait applies to the environment server and accepts "ready"')
						}
						const server = await ensureEnvironmentServer(workspace, environment, 'agent')
						if (server.server === undefined) {
							throw new Error(`environment "${environmentId}" has no server; pass identity to join a client`)
						}
						notes.push('环境服务端已启动；用 start + identity 可随时加入客户端。')
						if (wanted === undefined) {
							return { action, workspace, run: startedRun(server.server), notes }
						}
						const record = findRun(server.server.runId)
						if (record === undefined) throw new Error(`run ${server.server.runId} vanished before it could be watched`)
						const state = await waitForPhase(record, 'in-world', seconds * 1000)
						notes.push(describeOutcome(state.outcome, 'in-world', state.readiness.phase, seconds))
						if (state.readiness.crashReport !== undefined) notes.push(`崩溃报告：${state.readiness.crashReport}`)
						return { action, workspace, run: startedRun(server.server), runs: [runRowOf(state)], notes }
					}
					const joined = await joinEnvironment(workspace, environmentId, identity, 'agent', seconds * 1000)
					if (joined.existing) notes.push(`身份 ${identity} 已在环境 ${environmentId} 中运行，复用现有客户端。`)
					notes.push(`玩家身份 ${identity} 已加入环境 ${environmentId}。`)
					const started = startedRun(joined.run)
					if (wanted === undefined) {
						return { action, workspace, run: started, notes }
					}
					const record = findRun(joined.run.runId)
					if (record === undefined) throw new Error(`run ${joined.run.runId} vanished before it could be watched`)
					const state = await waitForPhase(record, wanted, seconds * 1000)
					notes.push(describeOutcome(state.outcome, wanted, state.readiness.phase, seconds))
					if ((wanted === 'window' || wanted === 'title') && joined.run.kind === 'client') {
						notes.push(
							`wait "${wanted}" 只确认${wanted === 'window' ? '窗口已创建' : '标题画面已出现'}，不确认是否进入世界；要确认进入存档或服务器请用 wait: "connected"。`,
						)
					}
					if (state.readiness.crashReport !== undefined) notes.push(`崩溃报告：${state.readiness.crashReport}`)
					return { action, workspace, run: started, runs: [runRowOf(state)], notes }
				}

				if (action === 'start') {
					const id = typeof args.id === 'string' ? args.id : ''
					if (!id) throw new Error('id is required for start')
					const config = await findConfig(workspace, id)
					if (config === undefined) throw new Error(`no config with id "${id}" in ${workspace}`)
					const run = await startConfig(workspace, id, 'agent')
					if (usesIsolatedDesktop(config)) {
						notes.push('独立桌面：窗口不会占用当前桌面；shot 的 auto 对客户端运行会选 game 通道，显式窗口通道会被拒绝')
					}
					if (run.jdwpPort !== undefined)
						notes.push(`JDWP 通过 init script 注入到本次构建的 JavaExec：127.0.0.1:${run.jdwpPort}`)
					const world = config.quickPlay?.singleplayer
					if (world !== undefined) {
						notes.push(
							config.world === undefined
								? `quickPlay 进入存档 ${world}（没有 world 块，存档缺失时不新建）`
								: `quickPlay 进入存档 ${world}；缺失时由该目标的服务端生成一次并缓存`,
						)
					} else if (config.quickPlay?.multiplayer !== undefined) {
						notes.push(`quickPlay 连接服务器 ${config.quickPlay.multiplayer}`)
					}
					const started = startedRun(run)
					const wanted = phaseOf(args.wait)
					if (wanted === undefined) {
						notes.push('进程在后台运行；要等就绪请带 wait，跟进状态用 status 或 logs。')
						return { action, workspace, run: started, notes }
					}
					const record = findRun(run.runId)
					if (record === undefined) throw new Error(`run ${run.runId} vanished before it could be watched`)
					const state = await waitForPhase(record, wanted, seconds * 1000)
					notes.push(describeOutcome(state.outcome, wanted, state.readiness.phase, seconds))
					if ((wanted === 'window' || wanted === 'title') && run.kind === 'client') {
						notes.push(
							`wait "${wanted}" 只确认${wanted === 'window' ? '窗口已创建' : '标题画面已出现'}，不确认是否进入世界；要确认进入存档或服务器请用 wait: "connected"。`,
						)
					}
					// Quick play fails quietly: a wrong save name, or a launcher that drops
					// the flags, leaves the client sitting at the title screen with nothing
					// in the log to say so.
					if (world !== undefined && state.outcome === 'incomplete' && state.readiness.phase === 'title') {
						notes.push(
							`客户端停在标题画面：quick play 没有生效。确认存档 ${world} 在游戏目录的 saves/${world} 里，并确认这个启动目标接受 --quickPlaySingleplayer`,
						)
					}
					if (state.readiness.crashReport !== undefined) notes.push(`崩溃报告：${state.readiness.crashReport}`)
					return { action, workspace, run: started, runs: [runRowOf(state)], notes }
				}

				if (action === 'stop') {
					if (environmentId !== undefined) {
						if (typeof args.run === 'string' || typeof args.id === 'string') {
							throw new Error('use either environment or run/id for stop, not both')
						}
						const { stopped } = await stopEnvironment(workspace, environmentId, identity)
						if (stopped.length === 0) notes.push(`环境 ${environmentId} 没有运行中的实例。`)
						else notes.push(`环境 ${environmentId} 已停止（${stopped.length} 个实例）。`)
						for (const run of stopped) notes.push(`已停止 ${run.runId}（pid ${run.pid}）`)
						return { action, workspace, notes }
					}
					const target = {
						...(typeof args.run === 'string' ? { run: args.run } : {}),
						...(typeof args.id === 'string' ? { id: args.id } : {}),
					}
					const { run, stopped } = await stopConfig(workspace, target)
					notes.push(
						stopped ? `已停止 ${run.runId}（pid ${run.pid}）` : `${run.runId}（pid ${run.pid}）已经退出，日志仍可读`,
					)
					return { action, workspace, notes }
				}

				if (action === 'logs') {
					const target = {
						...(typeof args.run === 'string' ? { run: args.run } : {}),
						...(typeof args.id === 'string' ? { id: args.id } : {}),
					}
					const count = Math.min(Math.max(Number.isFinite(args.lines) ? Number(args.lines) : 80, 1), 2000)
					const read = await readLog(workspace, target, {
						lines: count,
						...(typeof args.filter === 'string' && args.filter !== '' ? { filter: args.filter } : {}),
						...(Number.isFinite(args.since) ? { since: Number(args.since) } : {}),
						...(Number.isFinite(args.follow) ? { follow: Number(args.follow) } : {}),
					})
					if (read.lines.length === 0) {
						notes.push('这一段日志没有匹配的行；把 since 传成上一次的 cursor 可以只读新增部分')
					}
					return {
						action,
						workspace,
						logs: [{ run_id: read.run.runId, lines: read.lines, cursor: read.cursor, matched: read.matched }],
						notes,
					}
				}
				if (action === 'shot') {
					const requested = (args.channel ?? 'auto') as ShotChannel
					const givenPid = Number.isFinite(args.pid) ? Number(args.pid) : undefined
					const target = {
						...(typeof args.run === 'string' ? { run: args.run } : {}),
						...(typeof args.id === 'string' ? { id: args.id } : {}),
					}
					const record = givenPid === undefined ? resolveRun(workspace, target) : undefined
					const windowPid = givenPid ?? record?.pid
					if (givenPid === undefined && record === undefined) {
						throw new Error(
							'shot needs a process: pass pid for a game JVM this plugin did not start, or run / id for a run it started',
						)
					}
					const chosen = chooseShotChannel(requested, process.platform, record?.kind === 'client')
					if (chosen === 'game' && record?.kind === 'server') {
						throw new Error(
							'in-game screenshot needs a running client; this run is a dedicated server with no rendered frame',
						)
					}
					if (chosen !== 'game' && process.platform !== 'win32') {
						throw new Error(
							'window capture is available only on Windows; use channel "game" (in-game framebuffer) or auto',
						)
					}
					if (chosen !== 'game' && record?.desktop !== undefined) {
						throw new Error(
							`run ${record.runId} is on an isolated desktop (${record.desktop}); window capture cannot see it — use channel "game" (auto picks it for client runs)`,
						)
					}
					const label = record === undefined ? String(givenPid) : record.runId
					const outPath =
						typeof args.path === 'string' && args.path.trim() !== ''
							? path.resolve(args.path.trim())
							: path.join(dataDir(), 'shots', `${label}-${Date.now()}.png`)
					const seconds = Math.min(Math.max(Number.isFinite(args.timeout) ? Number(args.timeout) : 30, 1), 600)
					// The screenshot exists for the model to see it: resolve the image
					// route before spending time on the capture.
					const delivery = await prepareShotImage(ctx, exec)
					const captureWindowShot = async (channel: 'window' | 'print-window' | 'screen' = 'window') => {
						if (windowPid === undefined || !Number.isInteger(windowPid) || windowPid <= 0) {
							throw new Error(
								'shot needs a process: pass pid for a game JVM this plugin did not start, or run / id for a run it started',
							)
						}
						const mode = channel === 'window' ? 'auto' : channel
						const shot = await captureWindow(
							{ pid: windowPid, ...(record === undefined ? {} : { project: record.workspace }) },
							outPath,
							seconds * 1000,
							mode,
						)
						return {
							channel,
							backend: shot.backend,
							path: shot.path,
							pid: shot.pid,
							notes: [
								record === undefined
									? `按 pid ${windowPid} 找窗口：截图取自 pid ${shot.pid} 的窗口（${shot.backend}）`
									: `截图取自运行 ${record.runId} 的进程 pid ${windowPid} 的窗口（${shot.backend}）`,
							],
						}
					}
					const captureGameShot = async () => {
						const shot = await captureInGame({
							workspace: record?.workspace ?? workspace,
							...(givenPid === undefined ? {} : { pid: givenPid }),
							...(givenPid !== undefined || record?.jdwpPort === undefined ? {} : { jdwpPort: record.jdwpPort }),
							...(givenPid === undefined && record !== undefined ? { ownWorkspace: true } : {}),
							outPath,
							timeoutSeconds: seconds,
							signal: exec.signal,
						})
						return {
							channel: 'game' as const,
							backend: shot.backend,
							path: shot.path,
							pid: shot.pid,
							notes: [
								record === undefined
									? `游戏内帧缓冲截图取自 pid ${shot.pid}（Screenshot.grab）`
									: `游戏内帧缓冲截图取自运行 ${record.runId}（Screenshot.grab，pid ${shot.pid}）`,
							],
						}
					}
					let capture: Awaited<ReturnType<typeof captureWindowShot>> | Awaited<ReturnType<typeof captureGameShot>>
					if (chosen !== 'game') {
						capture = await captureWindowShot(chosen)
					} else {
						try {
							capture = await captureGameShot()
						} catch (error) {
							if (requested !== 'auto' || process.platform !== 'win32' || record?.desktop !== undefined) throw error
							const reason = (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0]
							notes.push(`游戏内截图失败（${reason}），改用窗口截图`)
							capture = await captureWindowShot('window')
						}
					}
					notes.push(...capture.notes)
					if (capture.channel === 'game' && record?.desktop !== undefined) {
						notes.push(`运行 ${record.runId} 位于独立桌面 ${record.desktop}；窗口截图不可见，本图取自游戏内帧缓冲`)
					}
					if (record?.kind === 'client') {
						const readiness = await readinessOf(record)
						if (readiness.phase !== 'in-world') {
							notes.push(`客户端不在世界里（${readiness.phase ?? 'launching'}）：画面可能还是标题或加载中`)
						}
					}
					const attachment = await attachShotImage(delivery, await readCapture(capture.path), capture.path)
					const width = attachment.original_width ?? attachment.width
					const height = attachment.original_height ?? attachment.height
					const shot = {
						path: capture.path,
						channel: capture.channel,
						backend: capture.backend,
						width,
						height,
						pid: capture.pid,
						attachment,
					}
					return { action, workspace, shot, notes }
				}
				if (action === 'cmd') {
					const command = typeof args.command === 'string' ? args.command.trim() : ''
					if (command === '') throw new Error('command is required for cmd')
					const target = {
						...(typeof args.run === 'string' ? { run: args.run } : {}),
						...(typeof args.id === 'string' ? { id: args.id } : {}),
					}
					const record = resolveRun(workspace, target)
					if (record === undefined) throw new Error('no matching run: pass run, or id of a config that was started')
					if (!isAlive(record.pid)) throw new Error(`run ${record.runId} is no longer running`)
					if (record.rcon !== undefined) {
						const result = await rconCommand({
							port: record.rcon.port,
							password: record.rcon.password,
							command,
						})
						const answers = result.responses.filter((response) => response !== '')
						if (answers.length === 0)
							notes.push(`${command} 没有输出；命令可能已经执行（例如 say 通常无返回），请在服务端日志或截图里确认`)
						notes.push(`经 RCON（127.0.0.1:${record.rcon.port}）到 ${record.kind} 运行 ${record.runId}`)
						return {
							action,
							workspace,
							cmd: { run_id: record.runId, command, responses: answers, via: 'rcon', ok: true },
							notes,
						}
					}
					// No RCON endpoint: a client run's integrated server has no such port,
					// so the command travels the attach channel instead. The game JVM is
					// not the process the plugin spawned (a Gradle run hands it to a
					// daemon), so discovery finds it, narrowed to this run's side.
					const seconds = Math.min(Math.max(Number.isFinite(args.timeout) ? Number(args.timeout) : 30, 1), 600)
					const outcome = await commandInGame({
						workspace: record.workspace,
						target: {
							...(record.jdwpPort === undefined ? {} : { jdwpPort: record.jdwpPort }),
							kind: record.kind,
						},
						command,
						timeoutSeconds: seconds,
						signal: exec.signal,
					})
					if (outcome.ok) {
						notes.push(
							`经 attach 通道在 ${record.kind} 运行 ${record.runId} 的服务端命令源上执行（pid ${outcome.attachedPid}，server 线程）`,
						)
						notes.push('通道不回收命令输出：反馈写在该进程的日志里，效果用 exec 读回')
					} else {
						notes.push(`经 attach 通道执行失败，“${STAGES[outcome.stage] ?? outcome.stage}”`)
						notes.push(outcome.result.trim().split(/\r?\n/).slice(0, 12).join('\n'))
						if (outcome.stage === 'server') notes.push('客户端只有在世界里才有集成服务端：等到 in-world 再执行命令')
						if (outcome.stage === 'command')
							notes.push('命令没能执行：原因见上一行；命令不存在或语法错误时，游戏会把反馈写进日志')
						if (outcome.stage === 'timeout') notes.push(`命令在 ${seconds}s 内没有返回，可能仍在服务端线程上运行`)
					}
					if (outcome.agentBuilt === true && (outcome.buildOutput ?? '').trim() !== '')
						notes.push(`agent 由 exec/ 源码构建：${tailOf(outcome.buildOutput ?? '', 4)}`)
					return {
						action,
						workspace,
						cmd: {
							run_id: record.runId,
							command,
							responses: outcome.ok ? [outcome.result] : [],
							via: 'channel',
							ok: outcome.ok,
							stage: outcome.stage,
						},
						notes,
					}
				}
				if (action === 'exec') {
					const code = typeof args.code === 'string' ? args.code : ''
					if (code.trim() === '') throw new Error('code is required for exec: pass the Java statements to run')
					const runId = typeof args.run === 'string' && args.run !== '' ? args.run : ''
					const configId = typeof args.id === 'string' && args.id !== '' ? args.id : ''
					const record =
						runId !== ''
							? resolveRun(workspace, { run: runId })
							: configId !== ''
								? resolveRun(workspace, { id: configId })
								: undefined
					if (runId !== '' && record === undefined) throw new Error(`no run with id "${runId}"`)
					if (configId !== '' && record === undefined)
						throw new Error(`no run with config id "${configId}" in ${workspace}`)
					const side = args.side === 'client' || args.side === 'server' ? args.side : undefined
					const pid = Number.isFinite(args.pid) ? Number(args.pid) : undefined
					if (record !== undefined && pid !== undefined) throw new Error('pass either run/id or pid for exec, not both')
					const thread = args.thread === 'game' || args.thread === 'background' ? args.thread : undefined
					const afterMs = Number.isFinite(args.afterMs) ? Number(args.afterMs) : undefined
					const seconds = Math.min(Math.max(Number.isFinite(args.timeout) ? Number(args.timeout) : 30, 1), 600)
					const outcome = await execInGame({
						workspace: record?.workspace ?? workspace,
						target: {
							...(pid === undefined ? {} : { pid }),
							...(pid === undefined && record?.jdwpPort !== undefined ? { jdwpPort: record.jdwpPort } : {}),
							kind: side ?? record?.kind,
						},
						code,
						timeoutSeconds: seconds,
						...(thread === undefined ? {} : { thread }),
						...(afterMs === undefined ? {} : { afterMs }),
						ownWorkspace: record !== undefined,
						signal: exec.signal,
					})
					if (!outcome.ok) notes.push(`失败发生在“${STAGES[outcome.stage] ?? outcome.stage}”`)
					if (outcome.thread === 'background' && outcome.hasGame === false)
						notes.push('该侧没有拿到游戏实例：片段在 agent 的请求线程执行，ctx.game() 为 null；片段可以自己去找。')
					else if (outcome.thread === 'background' && thread !== 'background')
						notes.push('该侧的游戏实例没有可用的 submit/execute：片段在 agent 的请求线程执行。')
					if (outcome.afterMs !== undefined)
						notes.push(`提交前先等待：要求 ${outcome.afterMs}ms，实际 ${outcome.waitedMs ?? 0}ms`)
					if (outcome.stage === 'timeout')
						notes.push(`片段在 ${seconds}s 内没有返回，可能仍在游戏里运行；结果无法回收。`)
					if (outcome.agentBuilt === true && (outcome.buildOutput ?? '').trim() !== '')
						notes.push(`agent 由 exec/ 源码构建：${tailOf(outcome.buildOutput ?? '', 4)}`)
					if (side === undefined && record === undefined)
						notes.push('既没有 run 也没有 side：按 client 处理，进程发现没有按侧收窄。')
					return {
						action,
						workspace,
						exec: {
							attached_pid: outcome.attachedPid,
							side: outcome.side,
							ok: outcome.ok,
							stage: outcome.stage,
							result: outcome.result,
							...(outcome.thread === undefined ? {} : { thread: outcome.thread }),
							...(outcome.afterMs === undefined ? {} : { after_ms: outcome.afterMs }),
							...(outcome.waitedMs === undefined ? {} : { waited_ms: outcome.waitedMs }),
							...(outcome.agentJar === undefined ? {} : { agent_jar: outcome.agentJar }),
							...(outcome.agentBuilt === undefined ? {} : { agent_built: outcome.agentBuilt }),
						},
						notes,
					}
				}
				throw new Error(`unsupported action: ${action}`)
			},
		}),
		{ when },
	)
}
