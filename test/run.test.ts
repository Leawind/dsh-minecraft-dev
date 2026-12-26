import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { launchPlan, runStateOf, sendRunCommand } from '../src/run-service.ts'
import { addRun, findRun, restoreRuns, type RunRecord } from '../src/run-state.ts'
import { decodePackets, encodePacket, RCON_TYPE } from '../src/rcon.ts'

// A run belongs to whoever stops it, not to the call that started it: POSIX
// launches lead their own process group, while a Windows launch stays in the
// Host's hidden console so Windows Terminal does not open a tab for it. Output
// arrives through pipes on both platforms. The platform is a parameter, so both
// branches are checked from either machine.

test('only POSIX launches detach, and only a batch wrapper goes through cmd.exe', () => {
	const batch = launchPlan({ file: 'C:\\w\\gradlew.bat', args: [':runClient'] }, true, 'C:\\w', { A: '1' })
	assert.match(batch.file, /cmd\.exe$/i)
	assert.deepEqual(batch.args, ['/d', '/s', '/c', 'C:\\w\\gradlew.bat :runClient'])
	assert.equal(batch.options.detached, false)
	assert.equal(batch.options.windowsHide, true)
	assert.equal(batch.options.stdio, 'pipe')
	// Only the batch path needs the whole command line handed over verbatim.
	assert.equal(batch.options.windowsVerbatimArguments, true)

	const posix = launchPlan({ file: '/w/gradlew', args: ['runClient'] }, false, '/w', { A: '1' })
	assert.equal(posix.file, '/w/gradlew')
	assert.deepEqual(posix.args, ['runClient'])
	assert.equal(posix.options.detached, true)
	assert.equal(posix.options.stdio, 'pipe')
	assert.equal(posix.options.windowsVerbatimArguments, undefined)

	// A command config runs directly on Windows too: only batch files need cmd.exe.
	const command = launchPlan({ file: 'C:\\jdk\\bin\\java.exe', args: ['-version'] }, true, 'C:\\w', {})
	assert.equal(command.file, 'C:\\jdk\\bin\\java.exe')
	assert.deepEqual(command.args, ['-version'])
	assert.equal(command.options.detached, false)
	assert.equal(command.options.windowsVerbatimArguments, undefined)
})

test('a server console command reaches rcon and is written back to the run log', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-console-'))
	context.after(async () => {
		await rm(root, { recursive: true, force: true })
	})
	const logPath = path.join(root, 'server.log')
	await writeFile(logPath, 'existing\n', 'utf8')

	const server = createServer((socket) => {
		let pending: Buffer = Buffer.alloc(0)
		socket.on('data', (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk])
			const decoded = decodePackets(pending)
			pending = decoded.rest
			for (const packet of decoded.packets) {
				if (packet.type === RCON_TYPE.authResponse) {
					const ok = packet.body === 'secret'
					socket.write(encodePacket({ id: ok ? packet.id : -1, type: RCON_TYPE.responseValue, body: '' }))
					continue
				}
				if (packet.type === RCON_TYPE.execCommand) {
					socket.write(encodePacket({ id: packet.id, type: RCON_TYPE.responseValue, body: `ran: ${packet.body}` }))
				}
			}
		})
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	context.after(() => {
		server.close()
	})
	const address = server.address()
	const port = typeof address === 'object' && address !== null ? address.port : 0

	const runId = `console-${Date.now()}`
	addRun({
		runId,
		configId: 'server',
		workspace: root,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		logPath,
		classes: [],
		kind: 'server',
		rcon: { port, password: 'secret' },
	})

	const result = await sendRunCommand(root, { run: runId }, 'list')
	assert.deepEqual(result.responses, ['ran: list'])
	const stored = await readFile(logPath, 'utf8')
	assert.match(stored, /\[console\] > list/)
	assert.match(stored, /\[console\] ran: list/)
	await assert.rejects(sendRunCommand(root, { run: runId }, '  '), /command is required/)
})

test('an environment login rejection blocks the client that followed it', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-login-block-'))
	context.after(async () => {
		await rm(root, { recursive: true, force: true })
	})
	const serverLog = path.join(root, 'server.log')
	const clientLog = path.join(root, 'client.log')
	const oldRejection = [
		'[05:20:00] [Server thread/INFO] (Minecraft) Disconnecting ProbePlayer (/127.0.0.1:1): You are not white-listed on this server!',
		'[05:20:00] [Server thread/INFO] (Minecraft) ProbePlayer (/127.0.0.1:1) lost connection: You are not white-listed on this server!',
		'',
	].join('\n')
	await writeFile(serverLog, oldRejection, 'utf8')
	await writeFile(clientLog, '[05:24:47] [Render thread/INFO] (Minecraft) Connecting to 127.0.0.1, 25565\n', 'utf8')

	const suffix = `${Date.now()}-${Math.random().toString(36).slice(2)}`
	const serverId = `blocked-server-${suffix}`
	const clientId = `blocked-client-${suffix}`
	const server: RunRecord = {
		runId: serverId,
		configId: 'server',
		workspace: root,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		logPath: serverLog,
		classes: [],
		kind: 'server',
		environmentId: 'probe',
	}
	const client: RunRecord = {
		runId: clientId,
		configId: 'client',
		workspace: root,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		logPath: clientLog,
		classes: [],
		kind: 'client',
		environmentId: 'probe',
		identity: 'ProbePlayer',
		environmentServerRunId: serverId,
		environmentServerLogOffset: Buffer.byteLength(oldRejection, 'utf8'),
	}
	addRun(server)
	addRun(client)

	// A rejection from an earlier attempt must not describe this new client.
	const fresh = await runStateOf(client, 'in-world')
	assert.equal(fresh.readiness.blocked, undefined)
	assert.equal(fresh.outcome, 'running')

	await appendFile(
		serverLog,
		'\u001b[0m[05:25:13] [Server thread/INFO] (Minecraft) Disconnecting ProbePlayer (/127.0.0.1:2): You are not white-listed on this server!\u001b[0m\n',
	)
	const blocked = await runStateOf(client, 'in-world')
	assert.match(blocked.readiness.blocked ?? '', /not white-listed/)
	assert.equal(blocked.outcome, 'failed')
})

test('run records survive a reload while their process is alive and stale ones are pruned', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-run-state-'))
	context.after(async () => {
		await rm(root, { recursive: true, force: true })
	})
	const file = path.join(root, 'run-state.json')
	restoreRuns(file)

	const runId = `live-${Date.now()}`
	const logPath = path.join(root, 'run.log')
	addRun({
		runId,
		configId: 'server',
		workspace: root,
		pid: process.pid,
		startedAt: new Date().toISOString(),
		logPath,
		origin: 'agent',
		classes: [],
		kind: 'server',
		rcon: { port: 25575, password: 'secret' },
	})
	const saved = JSON.parse(await readFile(file, 'utf8')) as { version: number; runs: Array<Record<string, unknown>> }
	assert.equal(saved.version, 1)
	assert.ok(saved.runs.some((row) => row['runId'] === runId && row['pid'] === process.pid && row['origin'] === 'agent'))
	assert.equal(
		saved.runs.some((row) => 'child' in row),
		false,
	)

	// A previous host left a still-running process and a dead one behind.
	const reloadedId = `reloaded-${Date.now()}`
	const staleId = `stale-${Date.now()}`
	const base = {
		configId: 'server',
		workspace: root,
		startedAt: new Date().toISOString(),
		logPath,
		origin: 'ui',
		classes: [],
		kind: 'server',
	}
	await writeFile(
		file,
		JSON.stringify({
			version: 1,
			runs: [
				{
					...base,
					runId: reloadedId,
					pid: process.pid,
					kind: 'client',
					environmentId: 'probe',
					identity: 'ProbePlayer',
					environmentServerRunId: 'server-before-reload',
					environmentServerLogOffset: 128,
				},
				{ ...base, runId: staleId, pid: 2_147_483_647 },
			],
		}),
		'utf8',
	)
	restoreRuns(file)
	assert.ok(findRun(reloadedId) !== undefined)
	assert.equal(findRun(reloadedId)?.origin, 'ui')
	assert.equal(findRun(reloadedId)?.environmentServerRunId, 'server-before-reload')
	assert.equal(findRun(reloadedId)?.environmentServerLogOffset, 128)
	assert.equal(findRun(staleId), undefined)
	const pruned = JSON.parse(await readFile(file, 'utf8')) as { runs: Array<Record<string, unknown>> }
	assert.ok(pruned.runs.some((row) => row['runId'] === reloadedId))
	assert.equal(
		pruned.runs.some((row) => row['runId'] === staleId),
		false,
	)
})
