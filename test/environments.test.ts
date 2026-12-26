import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
	normalizePlayerName,
	parseServerAddress,
	readEnvironment,
	readPlayers,
	validateEnvironmentFile,
} from '../src/environments.ts'
import {
	ensureEnvironmentServer,
	environmentView,
	joinEnvironment,
	joinEnvironmentReady,
	stopEnvironment,
} from '../src/environment-service.ts'
import { findRun, isAlive, listRuns } from '../src/run-state.ts'
import { waitForPhase, withIdentity } from '../src/run-service.ts'
import { handleRunRequest } from '../src/run-routes.ts'

function runnerSource(): string {
	return `const fs = require('fs')
const args = process.argv.slice(2)
console.log('wrapper ' + args.join(' '))
const scriptAt = args.indexOf('--init-script')
if (scriptAt >= 0 && args[scriptAt + 1]) {
	console.log('init-script-content:')
	console.log(fs.readFileSync(args[scriptAt + 1], 'utf8'))
}
const server = args.some((arg) => /runServer/.test(arg))
const client = args.some((arg) => /runClient/.test(arg))
if (server) console.log('[12:00:00] [Server thread/INFO]: Done (0.1s)! For help, type "help"')
if (client) {
	console.log('[12:00:00] [Render thread/INFO]: Backend library: LWJGL')
	console.log('[12:00:00] [Render thread/INFO]: OpenAL initialized')
	console.log('[12:00:00] [Render thread/INFO]: Connecting to 127.0.0.1, 25566')
	console.log('[12:00:00] [Render thread/INFO]: Player logged in with entity id 1 at (0, 0, 0)')
}
console.log('fake game ready')
setInterval(() => {}, 1000)
`
}

async function writeFakeWrapper(workspace: string): Promise<void> {
	await writeFile(path.join(workspace, 'fake-runner.cjs'), runnerSource(), 'utf8')
	if (process.platform === 'win32') {
		await writeFile(path.join(workspace, 'gradlew.bat'), '@echo off\r\nnode "%~dp0fake-runner.cjs" %*\r\n', 'utf8')
		return
	}
	const wrapper = path.join(workspace, 'gradlew')
	await writeFile(wrapper, '#!/bin/sh\nexec node "$(dirname "$0")/fake-runner.cjs" "$@"\n', 'utf8')
	await chmod(wrapper, 0o755)
}

async function waitForLog(logPath: string, text: string, timeoutMs = 10_000): Promise<string> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const log = await readFile(logPath, 'utf8').catch(() => '')
		if (log.includes(text)) return log
		if (Date.now() > deadline) throw new Error(`log never contained ${JSON.stringify(text)}: ${log.slice(-500)}`)
		await new Promise((resolve) => setTimeout(resolve, 50))
	}
}

test('environment definitions validate their address and required recipes', () => {
	assert.deepEqual(parseServerAddress('localhost'), { host: 'localhost', port: 25565 })
	assert.deepEqual(parseServerAddress('127.0.0.1:25566'), { host: '127.0.0.1', port: 25566 })
	assert.deepEqual(parseServerAddress('[::1]:25567'), { host: '::1', port: 25567 })
	assert.equal(parseServerAddress(''), undefined)
	assert.equal(parseServerAddress('host:not-a-port'), undefined)
	assert.equal(parseServerAddress('host:1:2'), undefined)

	const valid = validateEnvironmentFile({
		server: 'server',
		client: 'client',
		address: '127.0.0.1:25566',
	})
	assert.equal(valid.error, undefined)
	assert.equal(valid.environment?.server, 'server')
	assert.match(validateEnvironmentFile({ client: 'client' }).error ?? '', /address is required/)
	assert.match(
		validateEnvironmentFile({ server: 'server', client: 'client', address: 'nope:0' }).error ?? '',
		/address/,
	)
	assert.match(validateEnvironmentFile({}).error ?? '', /server or client/)
	assert.match(validateEnvironmentFile({ server: 'server', extra: true }).error ?? '', /unknown field/)
	assert.match(validateEnvironmentFile({ id: 'x', server: 'server' }).error ?? '', /id belongs/)
	assert.equal(normalizePlayerName(' Alice_1 '), 'Alice_1')
	assert.equal(normalizePlayerName('not a name'), undefined)
	assert.equal(normalizePlayerName('abcdefghijklmnopq'), undefined)
})

test('an identity replaces a stored username and leaves other arguments alone', () => {
	assert.deepEqual(withIdentity(['--keep', '--username', 'Stored', '--x', '--username=Other'], 'Alice'), [
		'--keep',
		'--x',
		'--username',
		'Alice',
	])
	assert.deepEqual(withIdentity(undefined, 'Bob'), ['--username', 'Bob'])
})

test('a server keeps running while clients join, leave and rejoin by identity', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-environments-'))
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	const workspace = path.join(root, 'project')
	await mkdir(path.join(workspace, '.dsh', 'minecraft-dev', 'runs'), { recursive: true })
	await mkdir(path.join(workspace, '.dsh', 'minecraft-dev', 'environments'), { recursive: true })
	await writeFakeWrapper(workspace)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'server.json'),
		JSON.stringify({ description: 'server', task: ':app:runServer', kind: 'server', gameDir: 'server-run' }),
		'utf8',
	)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client.json'),
		JSON.stringify({
			description: 'client',
			task: ':app:runClient',
			kind: 'client',
			args: ['--keep', '--username', 'Stored'],
			gameDir: 'client-run',
			windowTitle: false,
			quickPlay: { singleplayer: 'stored-save' },
		}),
		'utf8',
	)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'environments', 'test.json'),
		JSON.stringify({ server: 'server', client: 'client', address: '127.0.0.1:25566' }),
		'utf8',
	)
	context.after(async () => {
		await stopEnvironment(workspace, 'test').catch(() => undefined)
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})

	const environment = await readEnvironment(workspace, 'test')
	assert.ok(environment)

	// A ready-only join must not start the environment server as a side effect.
	await assert.rejects(joinEnvironmentReady(workspace, 'test', 'Eve', 'agent'), /has no running server/)
	assert.equal(listRuns().filter((record) => record.environmentId === 'test' && record.kind === 'server').length, 0)

	const first = await ensureEnvironmentServer(workspace, environment, 'agent')
	assert.equal(first.started, true)
	assert.ok(first.server)
	assert.equal(first.server.environmentId, 'test')
	const serverRecord = findRun(first.server.runId)
	assert.ok(serverRecord)
	const serverReady = await waitForPhase(serverRecord, 'in-world', 10_000)
	assert.equal(serverReady.readiness.serverReady, true)
	const properties = await readFile(path.join(workspace, 'server-run', 'server.properties'), 'utf8')
	assert.match(properties, /server-port=25566/)
	assert.match(properties, /enable-rcon=true/)

	const joinedAlice = await joinEnvironment(workspace, 'test', 'Alice', 'agent', 10_000)
	assert.equal(joinedAlice.existing, false)
	assert.equal(joinedAlice.run.identity, 'Alice')
	assert.equal(joinedAlice.run.environmentId, 'test')
	const aliceLog = await waitForLog(joinedAlice.run.logPath, 'fake game ready')
	assert.match(aliceLog, /--username'?, '?Alice|--username Alice/)
	assert.match(aliceLog, /--quickPlayMultiplayer'?, '?127\.0\.0\.1:25566|--quickPlayMultiplayer 127\.0\.0\.1:25566/)
	assert.match(aliceLog, /--keep/)
	assert.doesNotMatch(aliceLog, /Stored/)
	assert.doesNotMatch(aliceLog, /quickPlaySingleplayer/)

	const joinedBob = await joinEnvironmentReady(workspace, 'test', 'Bob', 'agent')
	assert.equal(joinedBob.existing, false)
	assert.notEqual(joinedBob.run.runId, joinedAlice.run.runId)
	assert.equal(joinedBob.run.identity, 'Bob')

	for (const joined of [joinedAlice, joinedBob]) {
		const record = findRun(joined.run.runId)
		assert.equal(record?.environmentServerRunId, first.server.runId)
		assert.ok((record?.environmentServerLogOffset ?? -1) >= 0)
	}

	const joinedAgain = await joinEnvironment(workspace, 'test', 'Alice', 'agent', 10_000)
	assert.equal(joinedAgain.existing, true)
	assert.equal(joinedAgain.run.runId, joinedAlice.run.runId)

	const liveClients = listRuns().filter(
		(record) => record.environmentId === 'test' && record.kind === 'client' && isAlive(record.pid),
	)
	assert.equal(liveClients.length, 2)
	assert.deepEqual(await readPlayers(workspace, 'test'), ['Alice', 'Bob'])
	const view = await environmentView(workspace, environment)
	assert.equal(view.server?.runId, first.server.runId)
	assert.deepEqual(
		view.clients.map((client) => client.identity),
		['Alice', 'Bob'],
	)

	const left = await stopEnvironment(workspace, 'test', 'Alice')
	assert.equal(left.stopped.length, 1)
	assert.equal(isAlive(joinedAlice.run.pid), false)
	assert.equal(isAlive(first.server.pid), true)
	assert.equal(isAlive(joinedBob.run.pid), true)

	const rejoined = await joinEnvironment(workspace, 'test', 'Alice', 'agent', 10_000)
	assert.equal(rejoined.existing, false)
	assert.notEqual(rejoined.run.runId, joinedAlice.run.runId)
	assert.equal(rejoined.run.identity, 'Alice')

	const stopped = await stopEnvironment(workspace, 'test')
	assert.ok(stopped.stopped.length >= 3)
	for (const record of listRuns().filter((entry) => entry.environmentId === 'test')) {
		assert.equal(isAlive(record.pid), false, `${record.runId} should be stopped`)
	}
})

test('the run route carries environments and their join/leave actions', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-env-routes-'))
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	const workspace = path.join(root, 'project')
	await mkdir(path.join(workspace, '.dsh', 'minecraft-dev', 'runs'), { recursive: true })
	await mkdir(path.join(workspace, '.dsh', 'minecraft-dev', 'environments'), { recursive: true })
	await writeFakeWrapper(workspace)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'server.json'),
		JSON.stringify({ task: ':app:runServer', kind: 'server', gameDir: 'server-run' }),
		'utf8',
	)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client.json'),
		JSON.stringify({ task: ':app:runClient', kind: 'client', gameDir: 'client-run', windowTitle: false }),
		'utf8',
	)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'environments', 'test.json'),
		JSON.stringify({ server: 'server', client: 'client', address: '127.0.0.1:25566' }),
		'utf8',
	)
	const post = async (body: Record<string, unknown>) => {
		const response = await handleRunRequest(
			new Request('http://127.0.0.1/api/minecraft-dev/runs', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			}),
			{ workspaceOfSession: async () => undefined },
		)
		return (await response.json()) as {
			ok: boolean
			error?: string
			value?: {
				environment?: { id: string; server?: { runId: string }; clients: Array<{ identity: string }> }
				stores?: unknown[]
				run?: { runId: string }
			}
		}
	}
	context.after(async () => {
		await stopEnvironment(workspace, 'test').catch(() => undefined)
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})

	const stores = await post({ action: 'stores', workspace })
	assert.equal(stores.ok, true, stores.error)
	const store = stores.value?.stores?.find((entry) => (entry as { workspace?: string }).workspace === workspace) as
		{ environments?: Array<{ id: string }> } | undefined
	assert.deepEqual(
		store?.environments?.map((environment) => environment.id),
		['test'],
	)

	const started = await post({ action: 'environment-start', workspace, environment: 'test' })
	assert.equal(started.ok, true, started.error)
	assert.equal(started.value?.environment?.id, 'test')
	assert.ok(started.value?.environment?.server)

	const joined = await post({ action: 'environment-join', workspace, environment: 'test', identity: 'Alice' })
	assert.equal(joined.ok, true, joined.error)
	assert.equal(joined.value?.run?.runId !== undefined, true)
	assert.equal(joined.value?.environment?.server?.runId, started.value?.environment?.server?.runId)
	assert.ok(joined.value?.environment?.clients.some((client) => client.identity === 'Alice'))

	const refreshed = await post({ action: 'stores', workspace })
	const refreshedStore = refreshed.value?.stores?.find(
		(entry) => (entry as { workspace?: string }).workspace === workspace,
	) as { environments?: Array<{ clients: Array<{ identity: string }> }> } | undefined
	assert.ok(refreshedStore?.environments?.[0]?.clients.some((client) => client.identity === 'Alice'))

	const left = await post({
		action: 'environment-stop',
		workspace,
		environment: 'test',
		identity: 'Alice',
	})
	assert.equal(left.ok, true, left.error)
	assert.equal(left.value?.environment?.clients.find((client) => client.identity === 'Alice') !== undefined, true)
	assert.ok(left.value?.environment?.server)
})

test('concurrent joins share one server and one client per identity', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-env-concurrent-'))
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	const workspace = path.join(root, 'project')
	await mkdir(path.join(workspace, '.dsh', 'minecraft-dev', 'runs'), { recursive: true })
	await mkdir(path.join(workspace, '.dsh', 'minecraft-dev', 'environments'), { recursive: true })
	await writeFakeWrapper(workspace)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'server.json'),
		JSON.stringify({ task: ':app:runServer', kind: 'server', gameDir: 'server-run' }),
		'utf8',
	)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs', 'client.json'),
		JSON.stringify({
			task: ':app:runClient',
			kind: 'client',
			gameDir: 'client-run',
			windowTitle: false,
		}),
		'utf8',
	)
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'environments', 'test.json'),
		JSON.stringify({ server: 'server', client: 'client', address: '127.0.0.1:25566' }),
		'utf8',
	)
	context.after(async () => {
		await stopEnvironment(workspace, 'test').catch(() => undefined)
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})

	const [aliceA, aliceB, bob] = await Promise.all([
		joinEnvironment(workspace, 'test', 'Alice', 'agent', 10_000),
		joinEnvironment(workspace, 'test', 'Alice', 'agent', 10_000),
		joinEnvironment(workspace, 'test', 'Bob', 'agent', 10_000),
	])
	assert.equal(aliceA.run.runId, aliceB.run.runId)
	assert.notEqual(aliceA.run.runId, bob.run.runId)
	const live = listRuns().filter((record) => record.environmentId === 'test' && isAlive(record.pid))
	assert.equal(live.filter((record) => record.kind === 'server').length, 1)
	assert.equal(live.filter((record) => record.kind === 'client').length, 2)
	const roster = JSON.parse(
		await readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'identities', 'test.json'), 'utf8'),
	) as { players: string[] }
	assert.deepEqual([...roster.players].sort(), ['Alice', 'Bob'])
})
