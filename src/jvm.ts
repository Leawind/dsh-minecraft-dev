/**
 * JVM process access: `jcmd` for inspection and the bundled JDI helper for
 * class redefinition. Every call here starts a JDK tool; the decisions live in
 * `hotswap.ts`.
 */

import { exec, execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { listeningPidFromLsof, listeningPidFromNetstat, listeningPidFromSs } from './listeners.ts'

const execAsync = promisify(exec) as (
	command: string,
	options: { timeout?: number; maxBuffer?: number; cwd?: string; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number; maxBuffer?: number; signal?: AbortSignal; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr: string }>

const TOOL_TIMEOUT_MS = 60_000
const MAX_BUFFER = 4 << 20

const EXECUTABLE_SUFFIX = process.platform === 'win32' ? '.exe' : ''

/** The JDK `java` to run: an explicit path, then `JAVA_HOME`, then PATH. */
export function resolveJava(explicit?: string): string {
	if (explicit) return explicit
	const home = process.env.JAVA_HOME
	if (home) return path.join(home, 'bin', `java${EXECUTABLE_SUFFIX}`)
	return 'java'
}

/** `jcmd` next to the chosen `java`, falling back to PATH. */
function siblingTool(java: string, tool: string): string {
	if (java === 'java') return 'jcmd'
	const candidate = path.join(path.dirname(java), `${tool}${EXECUTABLE_SUFFIX}`)
	return candidate
}

async function jcmd(args: readonly string[], java: string, signal?: AbortSignal): Promise<string> {
	const { stdout } = await execFileAsync(siblingTool(java, 'jcmd'), args, {
		timeout: TOOL_TIMEOUT_MS,
		maxBuffer: MAX_BUFFER,
		windowsHide: true,
		...(signal ? { signal } : {}),
	})
	return stdout
}

/** `jcmd -l`: every JVM the current user can see. */
export function listProcesses(java: string, signal?: AbortSignal): Promise<string> {
	return jcmd(['-l'], java, signal)
}

/** `jcmd <pid> VM.command_line`: the JVM arguments and main class of one process. */
export function commandLine(pid: number, java: string, signal?: AbortSignal): Promise<string> {
	return jcmd([String(pid), 'VM.command_line'], java, signal)
}

/** The process listening on a port, using the host's connection table when it exposes one. */
export async function listeningPid(port: number, signal?: AbortSignal): Promise<number | undefined> {
	const command = async (file: string, args: readonly string[]): Promise<string | undefined> => {
		try {
			const { stdout } = await execFileAsync(file, args, {
				timeout: 10_000,
				maxBuffer: 1 << 20,
				windowsHide: true,
				...(signal === undefined ? {} : { signal }),
			})
			return stdout
		} catch (error) {
			if (signal?.aborted) throw error
			return undefined
		}
	}
	if (process.platform === 'win32') {
		const output = await command('netstat', ['-ano', '-p', 'tcp'])
		return output === undefined ? undefined : listeningPidFromNetstat(output, port)
	}
	const bySs = async (): Promise<number | undefined> => {
		const output = await command('ss', ['-ltnp'])
		return output === undefined ? undefined : listeningPidFromSs(output, port)
	}
	const byLsof = async (): Promise<number | undefined> => {
		const output = await command('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])
		return output === undefined ? undefined : listeningPidFromLsof(output)
	}
	return process.platform === 'linux' ? ((await bySs()) ?? (await byLsof())) : ((await byLsof()) ?? (await bySs()))
}

/** The `java -version` banner of the chosen runtime. */
export async function javaVersion(java: string, signal?: AbortSignal): Promise<string> {
	try {
		const { stdout, stderr } = await execFileAsync(java, ['-version'], {
			timeout: TOOL_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
			windowsHide: true,
			...(signal ? { signal } : {}),
		})
		return `${stderr}\n${stdout}`
	} catch (error) {
		if (signal?.aborted) throw error
		return ''
	}
}

export interface CommandResult {
	code: number
	output: string
	/** the timeout killed the command; its side effects may be incomplete */
	timedOut: boolean
}

export interface RedefineResult {
	code: number
	stdout: string
	stderr: string
	/** the helper was killed while waiting on the target JVM */
	timedOut: boolean
}

/** Whether a child-process failure was killed by our timeout rather than by the process itself. */
function wasTimedOut(error: unknown): boolean {
	const failure = error as { killed?: boolean; code?: unknown }
	return failure.killed === true && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
}

/** Runs a shell command the caller supplied, such as a Gradle build. */
export async function runCommand(
	command: string,
	options: { cwd?: string; signal?: AbortSignal } = {},
): Promise<CommandResult> {
	try {
		const { stdout, stderr } = await execAsync(command, {
			timeout: 15 * 60_000,
			maxBuffer: MAX_BUFFER,
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
			...(options.signal ? { signal: options.signal } : {}),
		})
		return { code: 0, output: `${stdout}\n${stderr}`.trim(), timedOut: false }
	} catch (error) {
		if (options.signal?.aborted) throw error
		const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
		const code = typeof failure.code === 'number' ? failure.code : 1
		return {
			code,
			output: `${failure.stdout ?? ''}\n${failure.stderr ?? failure.message ?? ''}`.trim(),
			timedOut: wasTimedOut(error),
		}
	}
}

/** Path of the JDI helper that ships with this package. */
export function helperPath(): string {
	return fileURLToPath(new URL('../hotswap/Redefine.java', import.meta.url))
}

/** Redefines the given classes in the target JVM and returns the helper's output. */
export async function redefineClasses(
	java: string,
	port: number,
	entries: ReadonlyArray<{ name: string; path: string }>,
	options: { retry: boolean; signal?: AbortSignal },
): Promise<RedefineResult> {
	const args = ['--add-modules', 'jdk.jdi', helperPath(), String(port), options.retry ? 'retry' : 'once']
	for (const entry of entries) args.push(entry.name, entry.path)
	try {
		const { stdout, stderr } = await execFileAsync(java, args, {
			timeout: TOOL_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
			windowsHide: true,
			...(options.signal ? { signal: options.signal } : {}),
		})
		return { code: 0, stdout, stderr, timedOut: false }
	} catch (error) {
		if (options.signal?.aborted) throw error
		const failure = error as { code?: number; stdout?: string; stderr?: string; message?: string }
		return {
			code: typeof failure.code === 'number' ? failure.code : 1,
			stdout: failure.stdout ?? '',
			stderr: failure.stderr ?? failure.message ?? '',
			timedOut: wasTimedOut(error),
		}
	}
}
