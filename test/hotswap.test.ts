/**
 * End-to-end check of `mc_hotswap` against a real JVM: a throwaway Java program
 * is compiled twice, started with JDWP, and redefined through the tool. The
 * JDK is a hard requirement of the feature itself, so without one the suite
 * skips instead of failing.
 */

import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { apply } from '../src/index.ts'
import { parseRedefineReport } from '../src/hotswap.ts'
import { redefineClasses, resolveJava } from '../src/jvm.ts'
import { addRun } from '../src/run-state.ts'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number },
) => Promise<{ stdout: string; stderr: string }>

const JAVA = resolveJava()
const JAVAC = path.join(path.dirname(JAVA), process.platform === 'win32' ? 'javac.exe' : 'javac')
const PORT = 5019

const HOTSWAP_HOME = mkdtempSync(path.join(os.tmpdir(), 'dsh-mc-hotswap-home-'))
process.env.DSH_HOME = HOTSWAP_HOME
process.on('exit', () => rmSync(HOTSWAP_HOME, { recursive: true, force: true }))

const registered: ToolDefinition[] = []
apply({
	tools: { register: (definition: ToolDefinition) => registered.push(definition) },
	// The plugin wires the optional skills registration in a child fiber.
	inject: () => undefined,
} as never)
const hotswap = registered.find((definition) => definition.name === 'mc_hotswap')

const SOURCE = (body: string, extra = '') => `public class Test {
  ${extra}
  static int foo() { return ${body}; }
  public static void main(String[] args) throws Exception {
    for (int i = 0; i < 1000; i++) { System.out.println("value=" + foo()); Thread.sleep(100); }
  }
}
`

async function hasJdk(): Promise<boolean> {
	try {
		await execFileAsync(JAVA, ['-version'], { timeout: 20_000 })
		await execFileAsync(JAVAC, ['-version'], { timeout: 20_000 })
		return true
	} catch {
		return false
	}
}

async function waitForPort(port: number, timeoutMs = 20_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const reachable = await new Promise<boolean>((resolve) => {
			import('node:net').then(({ Socket }) => {
				const socket = new Socket()
				socket.once('connect', () => {
					socket.destroy()
					resolve(true)
				})
				socket.once('error', () => {
					socket.destroy()
					resolve(false)
				})
				socket.connect(port, '127.0.0.1')
			})
		})
		if (reachable) return
		await new Promise((resolve) => setTimeout(resolve, 200))
	}
	throw new Error(`JDWP port ${port} never opened`)
}

test(
	'redefines a changed method body and reports a schema change as needing a restart',
	{ skip: !(await hasJdk()) || !hotswap },
	async () => {
		const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-mc-hotswap-'))
		let child: ChildProcess | undefined
		try {
			const v1 = path.join(root, 'v1')
			const v2 = path.join(root, 'v2')
			const v3 = path.join(root, 'v3')
			const v4 = path.join(root, 'v4')
			const unusedDir = path.join(root, 'unused')
			const badDir = path.join(root, 'bad')
			for (const dir of [v1, v2, v3, v4, unusedDir, badDir]) await mkdir(dir, { recursive: true })
			await writeFile(path.join(badDir, 'Test.class'), Buffer.from([0xde, 0xad, 0xbe, 0xef]))

			const sourceFile = path.join(root, 'Test.java')
			await writeFile(sourceFile, SOURCE('1'))
			await execFileAsync(JAVAC, ['-d', v1, sourceFile], { timeout: 60_000 })

			await writeFile(sourceFile, SOURCE('2'))
			await execFileAsync(JAVAC, ['-d', v2, sourceFile], { timeout: 60_000 })

			await writeFile(sourceFile, SOURCE('3', 'static int extra = 7;'))
			await execFileAsync(JAVAC, ['-d', v3, sourceFile], { timeout: 60_000 })

			await writeFile(sourceFile, SOURCE('4', 'static int extraMethod() { return 7; }'))
			await execFileAsync(JAVAC, ['-d', v4, sourceFile], { timeout: 60_000 })

			const unusedSource = path.join(root, 'Unused.java')
			await writeFile(unusedSource, 'public class Unused {}\n')
			await execFileAsync(JAVAC, ['-d', unusedDir, unusedSource], { timeout: 60_000 })

			const compileScript = path.join(root, 'compile.cjs')
			await writeFile(compileScript, "require('node:fs').writeFileSync('compiled.txt', process.cwd())\n")

			child = spawn(
				JAVA,
				[`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${PORT}`, '-cp', v1, 'Test'],
				{
					stdio: 'ignore',
					windowsHide: true,
				},
			)
			assert.ok(child.pid !== undefined)
			const pid = child.pid
			await waitForPort(PORT)

			const execute = (args: Record<string, unknown>) =>
				hotswap!.execute(args, { signal: AbortSignal.timeout(120_000) } as never)

			const body = (await execute({ classes: [v2], pid })) as {
				results: Array<{ class: string; ok: boolean }>
			}
			assert.equal(body.results.length, 1)
			assert.equal(body.results[0].class, 'Test')
			assert.equal(body.results[0].ok, true, 'a method-body change is redefined')

			// Compilation runs in the workspace, and a relative class path is relative
			// to that same workspace rather than the host's working directory.
			const compiled = (await execute({
				workspace: root,
				classes: ['v2'],
				compile: 'node compile.cjs',
				pid,
				dry_run: true,
			})) as {
				compiled?: { cwd: string; exit_code: number }
				target?: { pid: number }
				classes: Array<{ path: string }>
			}
			assert.equal(compiled.compiled?.cwd, root)
			assert.equal(compiled.compiled?.exit_code, 0)
			assert.equal(compiled.target?.pid, pid)
			assert.equal(compiled.classes[0]?.path, path.join(v2, 'Test.class'))
			assert.equal(await readFile(path.join(root, 'compiled.txt'), 'utf8'), root)

			// A run record's pid is its wrapper. The game JVM is addressed by the
			// recorded JDWP port, so a live wrapper pid cannot redirect this call.
			addRun({
				runId: 'hotswap-test-run',
				configId: 'test',
				workspace: root,
				pid: process.pid,
				startedAt: new Date().toISOString(),
				logPath: path.join(root, 'run.log'),
				origin: 'agent',
				jdwpPort: PORT,
				classes: [v2],
				kind: 'client',
			})
			const fromRun = (await execute({ run: 'hotswap-test-run', dry_run: true })) as {
				target?: { pid: number; jdwp_port: number }
			}
			assert.equal(fromRun.target?.pid, pid)
			assert.equal(fromRun.target?.jdwp_port, PORT)
			for (const selector of [{ pid }, { port: PORT }, { main_class: 'Test' }]) {
				await assert.rejects(execute({ run: 'hotswap-test-run', ...selector }), /cannot be combined/)
			}
			await assert.rejects(
				execute({ run: 'hotswap-test-run', workspace: path.join(root, 'other') }),
				/does not match run/,
			)

			const schema = (await execute({ classes: [v3], pid })) as {
				results: Array<{ class: string; ok: boolean; kind?: string }>
			}
			assert.equal(schema.results[0].ok, false, 'adding a field is not a method-body change')
			assert.equal(schema.results[0].kind, 'structural')

			// A target where per-class retry is unsafe reports one failed batch
			// instead of hammering the JVM with a second round of redefinitions.
			const once = await redefineClasses(JAVA, PORT, [{ name: 'Test', path: path.join(v3, 'Test.class') }], {
				retry: false,
			})
			const onceReport = parseRedefineReport(once.stdout)
			assert.equal(onceReport.results.length, 0)
			assert.equal(onceReport.batch?.kind, 'structural')

			// Adding a method used to fall through the old message-based classifier.
			const addedMethod = (await execute({ classes: [v4], pid })) as {
				results: Array<{ class: string; ok: boolean; kind?: string }>
			}
			assert.equal(addedMethod.results[0].ok, false)
			assert.equal(addedMethod.results[0].kind, 'structural')

			const notLoaded = (await execute({ classes: [unusedDir], pid })) as {
				results: Array<{ class: string; ok: boolean; kind?: string }>
			}
			assert.equal(notLoaded.results[0]?.class, 'Unused')
			assert.equal(notLoaded.results[0]?.ok, false)
			assert.equal(notLoaded.results[0]?.kind, 'not-loaded')

			const invalid = (await execute({ classes: [badDir], pid })) as {
				results: Array<{ class: string; ok: boolean; kind?: string }>
			}
			assert.equal(invalid.results[0]?.class, 'Test')
			assert.equal(invalid.results[0]?.ok, false)
			assert.equal(invalid.results[0]?.kind, 'invalid-class')
		} finally {
			child?.kill()
			await rm(root, { recursive: true, force: true })
		}
	},
)
