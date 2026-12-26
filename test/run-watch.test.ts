/**
 * Async phase watches: each request becomes one agent-owned DSH job whose
 * completion notice carries the phase and the run state. Keep the notification
 * contract here so the tool does not grow a second delivery mechanism.
 */

import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { registerRunTools } from '../src/run-tools.ts'
import { addRun, type RunRecord } from '../src/run-state.ts'
import { registerRunWatches, watchTargetsOf, type WatchJobRegistry } from '../src/run-watch.ts'

type WatchSpec = Parameters<WatchJobRegistry['start']>[0]
type WatchHooks = ReturnType<WatchSpec['run']>

const WINDOW_LINE = '[12:00:00] [main/INFO]: Backend library: LWJGL version 3.3.3\n'
const LOADING_LINE = '[12:00:00] [Server thread/INFO]: Starting integrated minecraft server version 1.21.1\n'
const IN_WORLD_LINE = '[12:00:00] [Server thread/INFO]: Player joined the game\n'
const SERVER_READY_LINE = '[12:00:00] [Server thread/INFO]: Done (1.234s)! For help, type "help"\n'

let nextRun = 1

class FakeJobs implements WatchJobRegistry {
	readonly jobs = new Map<string, { id: string; spec: WatchSpec; hooks: WatchHooks }>()
	readonly kills: Array<{ id: string; caller?: string; reason?: string }> = []
	failAfter: number | undefined

	start(spec: WatchSpec): string {
		if (this.failAfter !== undefined && this.jobs.size >= this.failAfter) {
			throw new Error('job limit reached')
		}
		const id = `mc-watch-${this.jobs.size + 1}`
		const hooks = spec.run({ id })
		this.jobs.set(id, { id, spec, hooks })
		return id
	}

	kill(id: string, caller?: string, reason?: string): string {
		const job = this.jobs.get(id)
		if (job === undefined) return 'missing'
		this.kills.push({ id, ...(caller === undefined ? {} : { caller }), ...(reason === undefined ? {} : { reason }) })
		job.hooks.cancel(reason)
		return 'requested'
	}
}

async function createRun(kind: 'client' | 'server' = 'client'): Promise<{
	root: string
	log: string
	record: RunRecord
}> {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-watch-'))
	const log = path.join(root, `${kind}.log`)
	await writeFile(log, '', 'utf8')
	const record: RunRecord = {
		runId: `watch-${kind}-${Date.now()}-${nextRun++}`,
		configId: kind,
		workspace: root,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		logPath: log,
		classes: [],
		kind,
	}
	addRun(record)
	return { root, log, record }
}

function cleanup(context: TestContext, root: string, jobs?: FakeJobs): void {
	context.after(async () => {
		if (jobs !== undefined) {
			for (const job of jobs.jobs.values()) job.hooks.cancel('test cleanup')
			await Promise.all([...jobs.jobs.values()].map((job) => job.hooks.done))
		}
		await rm(root, { recursive: true, force: true })
	})
}

function withJobs(context: TestContext, root: string): FakeJobs {
	const jobs = new FakeJobs()
	cleanup(context, root, jobs)
	return jobs
}

async function within<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
				timer.unref()
			}),
		])
	} finally {
		if (timer !== undefined) clearTimeout(timer)
	}
}

function mcRunTool(jobs: FakeJobs): ToolDefinition {
	let tool: ToolDefinition | undefined
	registerRunTools(
		{
			tools: {
				register: (definition: ToolDefinition) => {
					tool = definition
					return () => {}
				},
			},
			get: (name: string) => (name === 'jobs' ? jobs : undefined),
		} as never,
		undefined,
		() => true,
	)
	assert.ok(tool)
	return tool
}

test('watch targets canonicalize client phases and reserve ready for servers', () => {
	assert.deepEqual(watchTargetsOf('client', ['window', 'window', 'connected', 'in-world']), [
		{ phase: 'window', wanted: 'window' },
		{ phase: 'in-world', wanted: 'in-world' },
	])
	assert.deepEqual(watchTargetsOf('server', ['ready', 'ready']), [{ phase: 'ready', wanted: 'in-world' }])
	assert.throws(() => watchTargetsOf('client', ['ready']), /client watch phases/)
	assert.throws(() => watchTargetsOf('server', ['window']), /server watch phases: ready/)
	assert.throws(() => watchTargetsOf('client', ['in-world', 'bogus']), /unknown watch phase "bogus"/)
	assert.throws(() => watchTargetsOf('client', []), /at least one phase/)
	assert.throws(() => watchTargetsOf('client', [1]), /strings/)
})

test('a watch completes with the reached phase and the run state', async (context) => {
	const { root, log, record } = await createRun()
	const jobs = withJobs(context, root)
	const [target] = watchTargetsOf('client', ['window'])
	const [watch] = registerRunWatches({
		registry: jobs,
		owner: 'session-1',
		toolCall: { callId: 'call-1', rootCallId: 'call-1' },
		record,
		targets: [target],
		timeoutMs: 5_000,
	})
	assert.equal(watch.phase, 'window')
	const job = jobs.jobs.get(watch.jobId)
	assert.ok(job)
	assert.equal(job.spec.kind, 'mc-watch')
	assert.equal(job.spec.owner, 'session-1')
	assert.deepEqual(job.spec.toolCall, { callId: 'call-1', rootCallId: 'call-1' })
	assert.match(job.spec.label, /client \(watch-client-.*\) until window/)

	await appendFile(log, WINDOW_LINE, 'utf8')
	const outcome = await within(job.hooks.done)
	assert.equal(outcome.status, 'completed')
	assert.match(outcome.result ?? '', /reached window/)
	assert.match(outcome.result ?? '', /phase=window/)
})

test('a watch for a server completes when the server is ready', async (context) => {
	const { root, log, record } = await createRun('server')
	const jobs = withJobs(context, root)
	await appendFile(log, SERVER_READY_LINE, 'utf8')
	const [target] = watchTargetsOf('server', ['ready'])
	const [watch] = registerRunWatches({
		registry: jobs,
		owner: 'session-1',
		record,
		targets: [target],
		timeoutMs: 5_000,
	})
	const outcome = await within(jobs.jobs.get(watch.jobId)!.hooks.done)
	assert.equal(outcome.status, 'completed')
	assert.match(outcome.result ?? '', /reached ready/)
	assert.match(outcome.result ?? '', /serverReady=true/)
})

test('a cancelled watch settles as killed without waiting for its timeout', async (context) => {
	const { root, record } = await createRun()
	const jobs = withJobs(context, root)
	const [target] = watchTargetsOf('client', ['in-world'])
	const [watch] = registerRunWatches({
		registry: jobs,
		owner: 'session-1',
		record,
		targets: [target],
		timeoutMs: 60_000,
	})
	const started = Date.now()
	jobs.kill(watch.jobId, 'session-1', 'no longer needed')
	const outcome = await within(jobs.jobs.get(watch.jobId)!.hooks.done)
	assert.equal(outcome.status, 'killed')
	assert.ok(Date.now() - started < 2_000)
})

test('a watch that times out reports the current phase', async (context) => {
	const { root, record } = await createRun()
	const jobs = withJobs(context, root)
	const [target] = watchTargetsOf('client', ['in-world'])
	const [watch] = registerRunWatches({
		registry: jobs,
		owner: 'session-1',
		record,
		targets: [target],
		timeoutMs: 50,
	})
	const outcome = await within(jobs.jobs.get(watch.jobId)!.hooks.done)
	assert.equal(outcome.status, 'failed')
	assert.match(outcome.detail ?? '', /timed out/)
	assert.match(outcome.result ?? '', /phase=none/)
})

test('a login rejection ends an in-world watch with the server reason', async (context) => {
	const client = await createRun('client')
	const server = await createRun('server')
	const jobs = withJobs(context, client.root)
	cleanup(context, server.root)
	server.record.environmentId = 'probe'
	client.record.environmentId = 'probe'
	client.record.identity = 'ProbePlayer'
	client.record.environmentServerRunId = server.record.runId
	client.record.environmentServerLogOffset = 0
	await writeFile(client.log, '[12:00:00] [Render thread/INFO]: Connecting to 127.0.0.1, 25565\n', 'utf8')
	await writeFile(
		server.log,
		'[12:00:01] [Server thread/INFO] (Minecraft) Disconnecting ProbePlayer (/127.0.0.1:2): You are not white-listed on this server!\n',
		'utf8',
	)
	const watch = registerRunWatches({
		registry: jobs,
		owner: 'session-1',
		record: client.record,
		targets: watchTargetsOf('client', ['in-world']),
		timeoutMs: 5_000,
	})[0]
	assert.ok(watch)
	const outcome = await within(jobs.jobs.get(watch.jobId)!.hooks.done, 2_000)
	assert.equal(outcome.status, 'failed')
	assert.match(outcome.detail ?? '', /blocked before in-world: You are not white-listed/)
	assert.match(outcome.result ?? '', /was blocked before reaching in-world: You are not white-listed/)
})

test('a failed multi-phase registration rolls back the watches it started', async (context) => {
	const { root, record } = await createRun()
	const jobs = withJobs(context, root)
	jobs.failAfter = 1
	const targets = watchTargetsOf('client', ['window', 'in-world'])
	assert.throws(
		() =>
			registerRunWatches({
				registry: jobs,
				owner: 'session-1',
				record,
				targets,
				timeoutMs: 5_000,
			}),
		/job limit reached/,
	)
	const first = [...jobs.jobs.values()][0]
	assert.ok(first)
	assert.deepEqual(jobs.kills, [{ id: first.id, caller: 'session-1', reason: 'phase subscription setup failed' }])
	assert.equal((await within(first.hooks.done)).status, 'killed')
})

test('phases is only for watch', async () => {
	const jobs = new FakeJobs()
	const tool = mcRunTool(jobs)
	const exec = {
		signal: AbortSignal.timeout(5_000),
		agent: { id: 'session-1' },
		callId: 'call-1',
		rootCallId: 'call-1',
	} as never
	await assert.rejects(
		tool.execute({ action: 'start', workspace: '/workspace', id: 'client', phases: ['in-world'] }, exec),
		/phases applies only to watch/,
	)
	assert.equal(jobs.jobs.size, 0)
})

test('mc_run watch returns job handles immediately and renders them', async (context) => {
	const { root, log, record } = await createRun()
	const jobs = withJobs(context, root)
	const tool = mcRunTool(jobs)
	const value = (await tool.execute(
		{ action: 'watch', workspace: root, run: record.runId, phases: ['window', 'in-world'], timeout: 5 },
		{
			signal: AbortSignal.timeout(10_000),
			agent: { id: 'session-1' },
			callId: 'call-1',
			rootCallId: 'call-1',
		} as never,
	)) as { action: string; run?: { run_id: string }; notes: string[] }
	assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value as never, ''), [])
	assert.equal(value.action, 'watch')
	assert.equal(value.run?.run_id, record.runId)
	assert.equal(jobs.jobs.size, 2)
	assert.ok([...jobs.jobs.values()].every((job) => job.spec.owner === 'session-1'))
	assert.deepEqual([...jobs.jobs.values()][0]?.spec.toolCall, { callId: 'call-1', rootCallId: 'call-1' })
	assert.match(value.notes.join('\n'), /阶段 in-world/)

	for (const job of jobs.jobs.values()) {
		assert.match(value.notes.join('\n'), new RegExp(job.id))
	}
	await appendFile(log, WINDOW_LINE + LOADING_LINE + IN_WORLD_LINE, 'utf8')
	for (const job of jobs.jobs.values()) {
		assert.equal((await within(job.hooks.done)).status, 'completed')
	}
	const blocks = tool.output.render({}, value as never)
	const text = blocks.map((block) => ('text' in block ? block.text : '')).join('\n')
	assert.match(text, /^watch · /)
	assert.match(text, new RegExp(`watching ${record.runId}`))
	assert.match(text, /阶段 window：后台任务 mc-watch-1/)
})
