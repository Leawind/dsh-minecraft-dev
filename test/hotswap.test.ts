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
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { apply } from '../src/index.ts'
import { resolveJava } from '../src/jvm.ts'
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
    for (int i = 0; i < 100; i++) { System.out.println("value=" + foo()); Thread.sleep(100); }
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
			for (const dir of [v1, v2, v3]) await mkdir(dir, { recursive: true })

			const sourceFile = path.join(root, 'Test.java')
			await writeFile(sourceFile, SOURCE('1'))
			await execFileAsync(JAVAC, ['-d', v1, sourceFile], { timeout: 60_000 })

			await writeFile(sourceFile, SOURCE('2'))
			await execFileAsync(JAVAC, ['-d', v2, sourceFile], { timeout: 60_000 })

			await writeFile(sourceFile, SOURCE('3', 'static int extra = 7;'))
			await execFileAsync(JAVAC, ['-d', v3, sourceFile], { timeout: 60_000 })

			child = spawn(
				JAVA,
				[`-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:${PORT}`, '-cp', v1, 'Test'],
				{
					stdio: 'ignore',
					windowsHide: true,
				},
			)
			await waitForPort(PORT)

			const body = (await hotswap!.execute({ classes: [v2], pid: child.pid }, {
				signal: AbortSignal.timeout(120_000),
			} as never)) as {
				results: Array<{ class: string; ok: boolean }>
			}
			assert.equal(body.results.length, 1)
			assert.equal(body.results[0].class, 'Test')
			assert.equal(body.results[0].ok, true, 'a method-body change is redefined')

			const schema = (await hotswap!.execute({ classes: [v3], pid: child.pid }, {
				signal: AbortSignal.timeout(120_000),
			} as never)) as {
				results: Array<{ class: string; ok: boolean; kind?: string }>
			}
			assert.equal(schema.results[0].ok, false, 'adding a field is not a method-body change')
			assert.equal(schema.results[0].kind, 'structural')
		} finally {
			child?.kill()
			await rm(root, { recursive: true, force: true })
		}
	},
)
