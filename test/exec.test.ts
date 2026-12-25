/**
 * The exec surface without a game: how a target is chosen, what the port file and
 * the agent's answer must say, and a real build of the agent jar with the JDK on
 * this machine. Nothing here starts Minecraft.
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import {
	agentJarPath,
	agentManifest,
	agentOptions,
	agentSourceRoot,
	ensureAgent,
	execDir,
	readAgentSources,
	sourceFingerprint,
} from '../src/agent.ts'
import {
	ExecFailure,
	PROTOCOL,
	namesWorkspace,
	parseAgentAnswer,
	parsePortFile,
	pickGameProcess,
	requestLineOf,
	sideOfProcess,
	tailOf,
} from '../src/exec.ts'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>

const CLIENT = { pid: 101, mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotClient' }
const SERVER = { pid: 202, mainClass: 'net.fabricmc.loader.impl.launch.knot.KnotServer' }
const PORT_FILE = { pid: 7, port: 5555, token: 'token', protocol: PROTOCOL, hash: 'abcdef' }

test('one game JVM is the answer; several need a side or a pid', () => {
	assert.deepEqual(pickGameProcess([CLIENT]), CLIENT)
	assert.throws(() => pickGameProcess([]), /no running Minecraft development JVM/)
	assert.equal(pickGameProcess([CLIENT, SERVER], 'server').pid, 202)
	assert.equal(pickGameProcess([CLIENT, SERVER], 'client').pid, 101)
	assert.throws(() => pickGameProcess([CLIENT, SERVER]), /Pass pid/)
	// Two clients are still ambiguous: a side cannot tell them apart.
	assert.throws(() => pickGameProcess([CLIENT, { pid: 303, mainClass: `${CLIENT.mainClass}` }], 'client'), /Pass pid/)
})

test('the side of a Fabric injector comes from its launch environment', () => {
	const injector = { pid: 404, mainClass: 'net.fabricmc.devlaunchinjector.Main' }
	assert.equal(sideOfProcess(injector, '-Dfabric.dli.env=server -Dfabric.log.disableAnsi=false'), 'server')
	assert.equal(sideOfProcess(injector, '-Dfabric.dli.env=client --quickPlayMultiplayer 127.0.0.1:25565'), 'client')
	assert.equal(sideOfProcess({ pid: 405, mainClass: 'com.example.Main' }, ''), undefined)
	assert.equal(sideOfProcess({ pid: 406, mainClass: 'com.example.Main' }, 'java -cp x Main nogui'), 'server')
})

test('a request names the protocol, token, side, deadline, operation and snippet', () => {
	const code = 'ctx.log("你好")\nreturn null'
	const line = requestLineOf({ token: 'abc', side: 'server', timeoutMs: 30_000, op: 'run', payload: code })
	const fields = line.trimEnd().split('\t')
	assert.deepEqual(fields.slice(0, 7), [String(PROTOCOL), 'abc', 'server', '30000', 'run', 'game', '0'])
	assert.equal(Buffer.from(fields[7] as string, 'base64').toString('utf8'), code)
	assert.ok(line.endsWith('\n'))
})

test('a request carries the thread and the wait, and a command carries its text', () => {
	const background = requestLineOf({
		token: 'abc',
		side: 'client',
		timeoutMs: 5_000,
		op: 'run',
		thread: 'background',
		afterMs: 1_000,
		payload: 'return null',
	})
	const fields = background.trimEnd().split('\t')
	assert.equal(fields[4], 'run')
	assert.equal(fields[5], 'background')
	assert.equal(fields[6], '1000')
	// A negative wait is not something to sleep: it becomes no wait at all.
	const negative = requestLineOf({
		token: 'abc',
		side: 'server',
		timeoutMs: 5_000,
		op: 'command',
		afterMs: -1,
		payload: '',
	})
	assert.equal(negative.trimEnd().split('\t')[6], '0')
	const command = requestLineOf({
		token: 'abc',
		side: 'server',
		timeoutMs: 5_000,
		op: 'command',
		payload: 'time set night',
	})
	assert.equal(command.trimEnd().split('\t')[4], 'command')
})

test('an agent answer keeps the step that failed', () => {
	assert.deepEqual(parseAgentAnswer('{"ok":true,"stage":"done","result":"java.lang.String: hi","thread":"game"}'), {
		ok: true,
		stage: 'done',
		result: 'java.lang.String: hi',
		thread: 'game',
	})
	const failed = parseAgentAnswer('{"ok":false,"stage":"compile","result":"DshSnippet.java:3: error"}')
	assert.equal(failed.stage, 'compile')
	assert.equal(failed.ok, false)
	assert.equal(failed.thread, undefined)
	assert.equal(parseAgentAnswer('{"ok":true,"result":"no stage"}').stage, 'exec')
	// The background thread and the wait are reported as the agent lived them.
	assert.deepEqual(parseAgentAnswer('{"ok":true,"stage":"done","result":"1","thread":"background","waited":1003}'), {
		ok: true,
		stage: 'done',
		result: '1',
		thread: 'background',
		waited: 1003,
	})
	// A command fails in its own step, which is not the snippet's.
	assert.equal(parseAgentAnswer('{"ok":false,"stage":"server","result":"no server"}').stage, 'server')
	assert.equal(parseAgentAnswer('{"ok":false,"stage":"command","result":"unknown"}').stage, 'command')
	assert.throws(() => parseAgentAnswer('not json'), /not JSON/)
	assert.throws(() => parseAgentAnswer('{"ok":true,"stage":"weird","result":""}'), /unknown stage/)
	assert.throws(() => parseAgentAnswer('{"ok":true,"stage":"done"}'), /no result text/)
})

test('the port file is trusted only for the pid, protocol and build it names', () => {
	assert.deepEqual(parsePortFile(JSON.stringify(PORT_FILE), { pid: 7, hash: 'abcdef' }), PORT_FILE)
	assert.throws(() => parsePortFile(JSON.stringify(PORT_FILE), { pid: 8, hash: 'abcdef' }), /belongs to pid 7/)
	assert.throws(
		() => parsePortFile(JSON.stringify({ ...PORT_FILE, protocol: PROTOCOL + 1 }), { pid: 7, hash: 'abcdef' }),
		/restart the game/,
	)
	assert.throws(() => parsePortFile(JSON.stringify(PORT_FILE), { pid: 7, hash: 'other' }), /restart the game/)
	assert.throws(() => parsePortFile('{', { pid: 7, hash: 'abcdef' }), /not JSON/)
	assert.throws(
		() => parsePortFile('{"pid":7,"port":0,"token":"","protocol":1}', { pid: 7, hash: '' }),
		/no usable endpoint/,
	)
})

test('a JVM is matched to the workspace it was launched from', () => {
	const line =
		'jvm_args: -Dfabric.dli.config=D:\\Work\\proj\\.gradle\\loom-cache\\launch.cfg java_command: net.fabricmc.devlaunchinjector.Main'
	assert.equal(namesWorkspace(line, 'D:/Work/proj'), true)
	assert.equal(namesWorkspace(line, 'D:\\Work\\proj\\'), true)
	assert.equal(namesWorkspace(line, 'D:/Work/other'), false)
	// An unnamed workspace matches nothing, so ambiguity is reported rather than guessed.
	assert.equal(namesWorkspace(line, ''), false)
})

test('a failure carries its step, and a tail keeps the end', () => {
	const failure = new ExecFailure('attach', 'access denied')
	assert.equal(failure.stage, 'attach')
	assert.equal(failure.message, 'access denied')
	assert.equal(tailOf('one\ntwo\n\nthree\nfour\n', 2), 'three\nfour')
})

test('the shipped agent is plain JDK code with a real entry point', async () => {
	const sources = await readAgentSources(agentSourceRoot())
	const names = sources.map((source) => source.name)
	assert.ok(names.includes('dshexec/DshExecAgent.java'))
	assert.ok(names.includes('dshexec/RunContext.java'))
	assert.ok(names.includes('attach/Attach.java'))
	const agent = sources.find((source) => source.name === 'dshexec/DshExecAgent.java')
	assert.match(agent?.text ?? '', /^package dshexec;$/m)
	assert.match(agent?.text ?? '', /public static void agentmain\(/)
	assert.match(agentManifest(), /^Manifest-Version: 1\.0$/m)
	assert.match(agentManifest(), /^Agent-Class: dshexec\.DshExecAgent$/m)
	assert.match(agentManifest('a.b.C'), /^Agent-Class: a\.b\.C$/m)
	const attach = sources.find((source) => source.name === 'attach/Attach.java')
	assert.match(attach?.text ?? '', /com\.sun\.tools\.attach\.VirtualMachine/)
	// No game class is imported at build time: snippets bring those, the agent does not.
	assert.doesNotMatch(
		sources.map((source) => source.text).join('\n'),
		/^import\s+(net\.minecraft|org\.lwjgl|com\.mojang)/m,
	)
})

test('the jar is keyed by its sources and the options carry the directory', () => {
	const left = [
		{ name: 'b.java', text: 'b' },
		{ name: 'a.java', text: 'a' },
	]
	assert.equal(sourceFingerprint(left), sourceFingerprint([...left].reverse()))
	assert.notEqual(sourceFingerprint(left), sourceFingerprint([{ name: 'a.java', text: 'changed' }]))
	assert.notEqual(sourceFingerprint(left), sourceFingerprint([{ name: 'a.java', text: 'a' }]))

	const directory = path.join(os.tmpdir(), 'dsh exec 中文')
	const options = agentOptions(directory, 'deadbeef')
	assert.match(options, new RegExp(`^v=${PROTOCOL}&hash=deadbeef&dir=`))
	const encoded = options.slice(options.indexOf('dir=') + 4)
	assert.equal(Buffer.from(encoded, 'base64url').toString('utf8'), directory)
	assert.equal(agentJarPath('/data', 'deadbeef1234567890'), path.join('/data', 'exec', 'agent-deadbeef1234.jar'))
	assert.equal(execDir('/data'), path.join('/data', 'exec'))
})

test('the agent jar builds from the shipped sources and names its entry point', async (context) => {
	if (!(await hasJdk())) {
		context.skip('no javac on PATH')
		return
	}
	const dataDir = await mkdtemp(path.join(os.tmpdir(), 'dsh-exec-agent-'))
	try {
		const first = await ensureAgent(dataDir, 'java')
		assert.equal(first.built, true, 'the first call compiles')
		assert.equal(first.jar, agentJarPath(dataDir, first.fingerprint))
		assert.ok(first.output !== undefined)

		const listed = await execFileAsync('jar', ['--list', '--file', first.jar])
		const entries = listed.stdout.split(/\r?\n/)
		for (const entry of [
			'META-INF/MANIFEST.MF',
			'Attach.class',
			'dshexec/DshExecAgent.class',
			'dshexec/RunContext.class',
			'dshexec/Snippet.class',
			'dshexec/Commands.class',
		]) {
			assert.ok(entries.includes(entry), `${entry} is in the jar`)
		}

		const extracted = path.join(dataDir, 'extract')
		await mkdir(extracted)
		await execFileAsync('jar', ['--extract', '--file', first.jar], { cwd: extracted })
		const manifest = await readFile(path.join(extracted, 'META-INF', 'MANIFEST.MF'), 'utf8')
		assert.match(manifest, /Agent-Class: dshexec\.DshExecAgent/)

		const second = await ensureAgent(dataDir, 'java')
		assert.equal(second.built, false, 'an unchanged build is reused')
		assert.equal(second.jar, first.jar)
	} finally {
		await rm(dataDir, { recursive: true, force: true })
	}
})

async function hasJdk(): Promise<boolean> {
	try {
		await execFileAsync('javac', ['-version'])
		await execFileAsync('jar', ['--version'])
		return true
	} catch {
		return false
	}
}
