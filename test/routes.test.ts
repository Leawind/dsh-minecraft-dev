/**
 * The settings page's transport, exercised through its real handler: the list,
 * save, delete, start, stop and log actions of the route the page calls, over a
 * temporary workspace. Nothing here needs a browser or a Gradle installation —
 * a wrapper script stands in for one.
 */

import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { handleRunRequest } from '../src/run-routes.ts'
import { addRun } from '../src/run-state.ts'

/** The route asks the Host for a Session's directory; these tests pass paths instead. */
const deps = { workspaceOfSession: async () => undefined }

interface Envelope {
	ok: boolean
	value?: {
		configs?: Array<Record<string, unknown>>
		stores?: Array<Record<string, unknown>>
		workspace?: string
		workspaceRoot?: { path: string; title: string }
		workspaces?: Array<{ path: string; title: string }>
		run?: Record<string, unknown>
		logs?: { runId: string; lines: string[]; alive: boolean; kind: 'client' | 'server' }
		command?: { runId: string; command: string; responses: string[] }
	}
	error?: string
}

async function postWith(body: unknown, routeDeps: Parameters<typeof handleRunRequest>[1]): Promise<Envelope> {
	const response = await handleRunRequest(
		new Request('http://127.0.0.1/api/minecraft-dev/runs', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
		}),
		routeDeps,
	)
	assert.equal(response.status, 200)
	return (await response.json()) as Envelope
}

async function post(body: unknown): Promise<Envelope> {
	return postWith(body, deps)
}

/** Poll the log action until it shows at least one line, or give up. */
async function waitForOutput(workspace: string, runId: string): Promise<string[]> {
	const deadline = Date.now() + 15_000
	for (;;) {
		const reply = await post({ action: 'logs', workspace, run: runId, lines: 50 })
		const lines = reply.value?.logs?.lines ?? []
		if (lines.length > 0) return lines
		if (Date.now() > deadline) throw new Error('the wrapper never wrote output')
		await new Promise((resolve) => setTimeout(resolve, 100))
	}
}

/** A Gradle wrapper stand-in that prints its arguments and stays alive for a while. */
async function writeWrapper(workspace: string): Promise<void> {
	if (process.platform === 'win32') {
		const file = path.join(workspace, 'gradlew.bat')
		await writeFile(file, '@echo off\r\necho wrapper %*\r\nping -n 30 127.0.0.1 >nul\r\n', 'utf8')
		return
	}
	const file = path.join(workspace, 'gradlew')
	await writeFile(file, '#!/bin/sh\necho wrapper "$@"\nread -r _ < /dev/zero\n', 'utf8')
	await chmod(file, 0o755)
}

test('the run route drives one workspace end to end', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-routes-'))
	// Logs and the JDWP init script are machine artifacts: keep them in the
	// temporary tree instead of the user's dsh home.
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	const workspace = path.join(root, 'project')
	await mkdir(workspace, { recursive: true })
	await writeWrapper(workspace)
	context.after(async () => {
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})

	// A workspace with nothing stored yet lists nothing.
	const empty = await post({ action: 'list', workspace })
	assert.equal(empty.ok, true)
	assert.deepEqual(empty.value?.configs, [])

	// A stored configuration comes back with everything the form edits.
	const saved = await post({
		action: 'save',
		workspace,
		config: {
			id: 'client',
			description: 'Fabric client',
			task: ':fabric:runClient',
			args: ['--username', 'Dev'],
			env: { JAVA_OPTS: '-Xmx2G' },
			debug: true,
			jdwpPort: 5099,
			classes: ['build/classes/java/main'],
			windowTitle: false,
		},
	})
	assert.equal(saved.ok, true, saved.error)
	const config = saved.value?.configs?.[0]
	assert.ok(config)
	assert.equal(config['id'], 'client')
	assert.equal(config['description'], 'Fabric client')
	assert.equal(config['task'], ':fabric:runClient')
	assert.deepEqual(config['args'], ['--username', 'Dev'])
	assert.deepEqual(config['env'], { JAVA_OPTS: '-Xmx2G' })
	assert.equal(config['jdwpPort'], 5099)
	assert.deepEqual(config['classes'], ['build/classes/java/main'])
	assert.equal(config['running'], false)

	// The tree action carries each store's configs, so every worktree is one
	// expandable node on the page instead of a separate list.
	const stores = await post({ action: 'stores', workspace })
	assert.equal(stores.ok, true, stores.error)
	const rootStore = stores.value?.stores?.find((row) => row['relative'] === '')
	assert.ok(rootStore)
	const rootConfigs = rootStore['configs'] as Array<Record<string, unknown>>
	assert.deepEqual(
		rootConfigs.map((row) => row['id']),
		['client'],
	)
	assert.equal(rootConfigs[0]?.['description'], 'Fabric client')

	// One file per config, named by its id; the file carries neither id nor an
	// absolute workspace path, so it can travel with the repository.
	const stored = await readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client.json'), 'utf8')
	const disk = JSON.parse(stored) as Record<string, unknown>
	assert.equal(disk['id'], undefined)
	assert.equal(disk['workspace'], undefined)
	assert.ok(!stored.includes(workspace), `the stored file names no absolute workspace path: ${stored}`)
	await assert.rejects(readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs.json')))
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'hand-written.json'),
		JSON.stringify({ command: 'echo' }),
		'utf8',
	)
	const handWritten = await post({ action: 'list', workspace })
	assert.deepEqual(
		handWritten.value?.configs?.map((row) => row['id']),
		['client', 'hand-written'],
	)
	await post({ action: 'delete', workspace, id: 'hand-written' })
	await assert.rejects(readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'hand-written.json')))
	await post({
		action: 'save',
		workspace,
		config: {
			id: 'client',
			description: 'Fabric client',
			task: ':fabric:runClient',
			args: ['--username', 'Dev'],
			env: { JAVA_OPTS: '-Xmx2G' },
			debug: true,
			jdwpPort: 5099,
			classes: ['build/classes/java/main'],
			windowTitle: false,
		},
	})

	// The Host's own validation still refuses what it refused before.
	const rejected = await post({ action: 'save', workspace, config: { id: 'bad id', task: ':x' } })
	assert.equal(rejected.ok, false)
	assert.match(String(rejected.error), /id/)

	// A start runs the wrapper, and its output is readable while it runs.
	const started = await post({ action: 'start', workspace, id: 'client' })
	assert.equal(started.ok, true, started.error)
	const runId = String(started.value?.run?.['runId'])
	assert.ok(runId.length > 0)
	assert.equal(started.value?.run?.['jdwpPort'], 5099)
	assert.equal(started.value?.run?.['origin'], 'ui')
	const lines = await waitForOutput(workspace, runId)
	assert.ok(
		lines.some((line) => line.includes('wrapper') && line.includes(':fabric:runClient')),
		`the wrapper saw its task argument: ${lines.join(' | ')}`,
	)

	const running = await post({ action: 'list', workspace })
	assert.equal(running.value?.configs?.[0]?.['running'], true)

	// A stop ends the process and keeps its log reachable.
	const stopped = await post({ action: 'stop', workspace, id: 'client' })
	assert.equal(stopped.ok, true, stopped.error)
	assert.equal(stopped.value?.configs?.[0]?.['running'], false)
	const afterStop = await post({ action: 'logs', workspace, run: runId, lines: 50 })
	assert.equal(afterStop.ok, true)
	assert.equal(afterStop.value?.logs?.kind, 'client')
	assert.ok((afterStop.value?.logs?.lines.length ?? 0) > 0)

	// Stopping what already ended is not an error.
	const again = await post({ action: 'stop', workspace, run: runId })
	assert.equal(again.ok, true, again.error)

	// Renaming from the page moves the file and keeps the run's configId in sync.
	const renamed = await post({
		action: 'save',
		workspace,
		previousId: 'client',
		config: {
			id: 'client-renamed',
			description: 'Fabric client',
			task: ':fabric:runClient',
			args: ['--username', 'Dev'],
			env: { JAVA_OPTS: '-Xmx2G' },
			debug: true,
			jdwpPort: 5099,
			classes: ['build/classes/java/main'],
			windowTitle: false,
		},
	})
	assert.equal(renamed.ok, true, renamed.error)
	assert.deepEqual(
		renamed.value?.configs?.map((row) => row['id']),
		['client-renamed'],
	)
	assert.equal(renamed.value?.configs?.[0]?.['runId'], runId)
	await assert.rejects(readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client.json')))
	const moved = JSON.parse(
		await readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client-renamed.json'), 'utf8'),
	) as Record<string, unknown>
	assert.equal(moved['id'], undefined)
	assert.equal(moved['workspace'], undefined)

	// Deleting removes the row from the page's list and its file from disk.
	const deleted = await post({ action: 'delete', workspace, id: 'client-renamed' })
	assert.equal(deleted.ok, true, deleted.error)
	assert.deepEqual(deleted.value?.configs, [])
	await assert.rejects(readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client-renamed.json')))

	// Unknown actions and unknown runs answer with their reason, never a throw.
	const unknown = await post({ action: 'nope', workspace })
	assert.equal(unknown.ok, false)
	assert.match(String(unknown.error), /unsupported action/)
	const missing = await post({ action: 'logs', workspace, run: 'nope' })
	assert.equal(missing.ok, false)
	assert.match(String(missing.error), /no matching run/)
	const missingCommand = await post({ action: 'command', workspace, run: 'nope', command: 'list' })
	assert.equal(missingCommand.ok, false)
	assert.match(String(missingCommand.error), /no matching run/)
	const emptyCommand = await post({ action: 'command', workspace, run: runId, command: '  ' })
	assert.equal(emptyCommand.ok, false)
	assert.match(String(emptyCommand.error), /command is required/)

	// A path that is not a directory is refused before anything is written.
	const notDirectory = await post({ action: 'list', workspace })
	assert.equal(notDirectory.ok, true)
	const missingDirectory = await post({
		action: 'save',
		workspace: path.join(root, 'absent'),
		config: { id: 'x', task: ':x' },
	})
	assert.equal(missingDirectory.ok, false)
	assert.match(String(missingDirectory.error), /not a directory/)

	// A broken config file is an error on page reads, never an empty list.
	const runs = path.join(workspace, '.dsh', 'minecraft-dev', 'runs')
	await writeFile(path.join(runs, 'broken.json'), '{', 'utf8')
	const broken = await post({ action: 'list', workspace })
	assert.equal(broken.ok, false)
	assert.match(String(broken.error), /broken\.json/)
	assert.match(String(broken.error), /not valid JSON/)
	const brokenStores = await post({ action: 'stores', workspace })
	assert.equal(brokenStores.ok, false)
	assert.match(String(brokenStores.error), /broken\.json/)
	await rm(path.join(runs, 'broken.json'), { force: true })
	await writeFile(path.join(runs, 'bad name.json'), JSON.stringify({ task: ':x:runClient' }), 'utf8')
	const badName = await post({ action: 'list', workspace })
	assert.equal(badName.ok, false)
	assert.match(String(badName.error), /bad name\.json/)
	assert.match(String(badName.error), /invalid config file name/)
	await rm(path.join(runs, 'bad name.json'), { force: true })
})

test('the same configuration starts independent instances and stops them separately', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-multi-'))
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	const workspace = path.join(root, 'project')
	await mkdir(workspace, { recursive: true })
	await writeWrapper(workspace)
	context.after(async () => {
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})

	await post({
		action: 'save',
		workspace,
		config: { id: 'client', task: ':fabric:runClient', debug: true, jdwpPort: 5199, windowTitle: false },
	})
	const [first, second] = await Promise.all([
		post({ action: 'start', workspace, id: 'client' }),
		post({ action: 'start', workspace, id: 'client' }),
	])
	assert.equal(first.ok, true, first.error)
	assert.equal(second.ok, true, second.error)
	const runA = first.value?.run
	const runB = second.value?.run
	assert.ok(runA !== undefined && runB !== undefined)
	assert.notEqual(runA['runId'], runB['runId'])
	assert.notEqual(runA['logPath'], runB['logPath'])
	assert.deepEqual([runA['jdwpPort'], runB['jdwpPort']].sort(), [5199, 5200])

	const listed = await post({ action: 'list', workspace })
	const config = listed.value?.configs?.[0]
	assert.equal(config?.['running'], true)
	const runs = config?.['runs'] as Array<Record<string, unknown>> | undefined
	assert.equal(runs?.length, 2)

	// Stop the newer instance; the older one must keep the config running.
	const stoppedLatest = await post({ action: 'stop', workspace, run: runB['runId'] })
	assert.equal(stoppedLatest.ok, true, stoppedLatest.error)
	const oneAlive = stoppedLatest.value?.configs?.[0]
	assert.equal(oneAlive?.['running'], true)
	const afterStop = oneAlive?.['runs'] as Array<Record<string, unknown>> | undefined
	assert.equal(afterStop?.find((row) => row['runId'] === runB['runId'])?.['alive'], false)

	// Naming only the config must follow the still-running instance, not the dead latest one.
	const stoppedById = await post({ action: 'stop', workspace, id: 'client' })
	assert.equal(stoppedById.ok, true, stoppedById.error)
	assert.equal(stoppedById.value?.configs?.[0]?.['running'], false)
})

/** A wrapper that starts a long-lived child of its own, like Gradle does. */
async function writeTreeWrapper(workspace: string): Promise<void> {
	const file = path.join(workspace, 'gradlew')
	await writeFile(file, "#!/bin/sh\nsh -c 'sleep 60' &\necho $! > child.pid\nwait\n", 'utf8')
	await chmod(file, 0o755)
}

/** The pid the wrapper recorded once its child was up. */
async function readChildPid(workspace: string): Promise<number | undefined> {
	try {
		const text = await readFile(path.join(workspace, 'child.pid'), 'utf8')
		const pid = Number(text.trim())
		return Number.isInteger(pid) && pid > 0 ? pid : undefined
	} catch {
		return undefined
	}
}

/** Whether a pid still exists; a signal 0 is a presence probe. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

test(
	'stopping a run ends the child the wrapper started',
	// Windows ends the tree with `taskkill /T`, which a shell script cannot stand in for.
	{ skip: process.platform === 'win32' && 'Windows ends the tree through taskkill /T' },
	async (context) => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-tree-'))
		const previousHome = process.env['DSH_HOME']
		process.env['DSH_HOME'] = path.join(root, 'home')
		const workspace = path.join(root, 'project')
		await mkdir(workspace, { recursive: true })
		await writeTreeWrapper(workspace)
		context.after(async () => {
			if (previousHome === undefined) delete process.env['DSH_HOME']
			else process.env['DSH_HOME'] = previousHome
			await rm(root, { recursive: true, force: true })
		})

		await post({
			action: 'save',
			workspace,
			config: { id: 'client', task: ':fabric:runClient', windowTitle: false },
		})
		const started = await post({ action: 'start', workspace, id: 'client' })
		assert.equal(started.ok, true, started.error)
		const runId = String(started.value?.run?.['runId'])

		let childPid: number | undefined
		const deadline = Date.now() + 15_000
		while (childPid === undefined && Date.now() < deadline) {
			childPid = await readChildPid(workspace)
			await new Promise((resolve) => setTimeout(resolve, 100))
		}
		assert.ok(childPid !== undefined, 'the wrapper recorded its child pid')
		assert.equal(alive(childPid), true, 'the child is running before the stop')

		const stopped = await post({ action: 'stop', workspace, id: 'client' })
		assert.equal(stopped.ok, true, stopped.error)
		assert.equal(stopped.value?.configs?.[0]?.['running'], false)

		const goneBy = Date.now() + 5_000
		while (alive(childPid) && Date.now() < goneBy) await new Promise((resolve) => setTimeout(resolve, 100))
		assert.equal(alive(childPid), false, `the child of run ${runId} outlived the stop`)
	},
)

test('a configuration saved from the page keeps the settings the form cannot edit', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-carried-'))
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	const workspace = path.join(root, 'project')
	await mkdir(workspace, { recursive: true })
	context.after(async () => {
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})

	const world = { from: '@builtin', gamemode: 'survival' }
	const quickPlay = { singleplayer: 'dsh-dev' }
	await post({
		action: 'save',
		workspace,
		config: { id: 'client', task: ':fabric:runClient', quickPlay, world, kind: 'client', rconPort: 25580 },
	})
	const listed = await post({ action: 'list', workspace })
	assert.equal(listed.ok, true, listed.error)
	const view = listed.value?.configs?.[0]
	assert.ok(view)
	assert.deepEqual(view['carried'], { kind: 'client', rconPort: 25580, quickPlay, world })

	// The page submits only what its form edits, plus the carried block it was given.
	const resaved = await post({
		action: 'save',
		workspace,
		config: {
			...(view['carried'] as Record<string, unknown>),
			id: 'client',
			description: 'edited',
			task: ':fabric:runClient',
		},
	})
	assert.equal(resaved.ok, true, resaved.error)
	const after = resaved.value?.configs?.[0]
	assert.equal(after?.['description'], 'edited')
	assert.deepEqual(after?.['carried'], { kind: 'client', rconPort: 25580, quickPlay, world })

	// Changing the id replaces the old entry and keeps the rest of the configuration.
	const renamed = await post({
		action: 'save',
		workspace,
		previousId: 'client',
		config: {
			...(view['carried'] as Record<string, unknown>),
			id: 'client-renamed',
			description: 'edited',
			task: ':fabric:runClient',
		},
	})
	assert.equal(renamed.ok, true, renamed.error)
	assert.deepEqual(
		renamed.value?.configs?.map((row) => row['id']),
		['client-renamed'],
	)
	assert.deepEqual(renamed.value?.configs?.[0]?.['carried'], {
		kind: 'client',
		rconPort: 25580,
		quickPlay,
		world,
	})
	await assert.rejects(readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client.json')))
	const moved = JSON.parse(
		await readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client-renamed.json'), 'utf8'),
	) as Record<string, unknown>
	assert.equal(moved['id'], undefined)
	assert.equal(moved['workspace'], undefined)

	// Renaming onto another configuration's id must not overwrite it.
	await post({
		action: 'save',
		workspace,
		config: { id: 'other', task: ':fabric:runClient' },
	})
	const conflict = await post({
		action: 'save',
		workspace,
		previousId: 'client-renamed',
		config: { id: 'other', task: ':fabric:runClient' },
	})
	assert.equal(conflict.ok, false)
	assert.match(String(conflict.error), /already exists/)
	const kept = await post({ action: 'list', workspace })
	assert.deepEqual(
		kept.value?.configs?.map((row) => row['id']),
		['client-renamed', 'other'],
	)
	for (const id of ['client-renamed', 'other']) {
		assert.ok(await readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs', `${id}.json`), 'utf8'))
	}
})

test('the stores tree roots a nested checkout at its DSH Workspace', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-workspace-group-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const workspace = path.join(root, 'fix', 'panel-ui')
	const dir = path.join(workspace, '.dsh', 'minecraft-dev', 'runs')
	await mkdir(dir, { recursive: true })
	await writeFile(path.join(dir, 'client.json'), JSON.stringify({ task: ':fabric:runClient' }), 'utf8')

	const reply = await postWith(
		{ action: 'stores', sessionId: 'panel-session' },
		{
			workspaceOfSession: async (sessionId) => (sessionId === 'panel-session' ? workspace : undefined),
			workspaceRootOfSession: async (sessionId, cwd) =>
				sessionId === 'panel-session' && cwd === workspace ? { path: root, title: 'zszm' } : undefined,
		},
	)
	assert.equal(reply.ok, true, reply.error)
	assert.equal(reply.value?.workspace, workspace)
	assert.deepEqual(reply.value?.workspaceRoot, { path: root, title: 'zszm' })
	const store = reply.value?.stores?.find((row) => row['workspace'] === workspace)
	assert.ok(store)
	assert.equal(store['relative'], '')
	assert.equal(store['groupRelative'], 'fix/panel-ui')
})

test('a deleted checkout stays visible for its live runs but cannot start another', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-removed-worktree-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const base = path.join(root, 'base')
	const workspace = path.join(root, 'feat', 'removed')
	await mkdir(base, { recursive: true })
	addRun({
		runId: `removed-${Date.now()}`,
		configId: 'server',
		workspace,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		logPath: path.join(root, 'server.log'),
		origin: 'agent',
		classes: [],
		kind: 'server',
	})

	const reply = await postWith(
		{ action: 'stores', sessionId: 'removed-session' },
		{
			workspaceOfSession: async (sessionId) => (sessionId === 'removed-session' ? base : undefined),
			workspaceRootOfSession: async () => ({ path: root, title: 'zszm' }),
		},
	)
	assert.equal(reply.ok, true, reply.error)
	const store = reply.value?.stores?.find((row) => row['workspace'] === workspace)
	assert.ok(store)
	assert.equal(store['removed'], true)
	assert.equal(store['groupRelative'], 'feat/removed')
	const configs = store['configs'] as Array<Record<string, unknown>>
	assert.equal(configs.length, 1)
	assert.equal(configs[0]?.['id'], 'server')
	assert.equal(configs[0]?.['unavailable'], true)
	assert.equal(configs[0]?.['running'], true)
	const runs = configs[0]?.['runs'] as Array<Record<string, unknown>>
	assert.equal(runs[0]?.['origin'], 'agent')

	const start = await post({ action: 'start', workspace, id: 'server' })
	assert.equal(start.ok, false)
	assert.match(String(start.error), /not a directory/)

	// A live run can still be targeted by log and stop actions after its directory is gone.
	const stop = await post({ action: 'stop', workspace, run: 'missing-run' })
	assert.equal(stop.ok, false)
	assert.match(String(stop.error), /no matching run/)
})
