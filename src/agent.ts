/**
 * The agent jar: source files that ship with the package, compiled and packed by
 * the caller's own JDK the first time a snippet runs, and reused afterwards for as
 * long as the sources are unchanged.
 *
 * The jar holds plain JDK code only — no Minecraft class is referenced — so it
 * builds for every target the plugin serves. `exec/attach/Attach.java` travels in
 * the same jar and is the one-shot program that attaches it.
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { PROTOCOL } from './exec.ts'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number; maxBuffer?: number; windowsHide?: boolean; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>

const BUILD_TIMEOUT_MS = 120_000
const MAX_BUFFER = 8 << 20
const EXECUTABLE_SUFFIX = process.platform === 'win32' ? '.exe' : ''

/** The class the manifest names; the agent's entry point. */
export const AGENT_CLASS = 'dshexec.DshExecAgent'

/** One Java source of the agent, as the build reads it. */
export interface AgentSource {
	/** path relative to `exec/`, with `/` separators */
	name: string
	text: string
}

/** The jar contents' identity: names and text, nothing about this machine. */
export function sourceFingerprint(sources: readonly AgentSource[]): string {
	const hash = createHash('sha256')
	for (const source of [...sources].sort((left, right) => left.name.localeCompare(right.name))) {
		hash.update(source.name)
		hash.update('\0')
		hash.update(source.text)
		hash.update('\0')
	}
	return hash.digest('hex')
}

/** The manifest that makes the jar an agent. */
export function agentManifest(agentClass: string = AGENT_CLASS): string {
	return ['Manifest-Version: 1.0', `Agent-Class: ${agentClass}`, 'Can-Redefine-Classes: false', ''].join('\n') + '\n'
}

/** The options string the attach helper hands to `agentmain`. */
export function agentOptions(execDir: string, fingerprint: string): string {
	const dir = Buffer.from(execDir, 'utf8').toString('base64url')
	return `v=${PROTOCOL}&hash=${fingerprint}&dir=${dir}`
}

/** The directory the agent's port files and jars live in. */
export function execDir(dataDir: string): string {
	return path.join(dataDir, 'exec')
}

/** Where the jar for one fingerprint is cached; a rebuild never overwrites a loaded jar. */
export function agentJarPath(dataDir: string, fingerprint: string): string {
	return path.join(execDir(dataDir), `agent-${fingerprint.slice(0, 12)}.jar`)
}

/** The bundled sources: everything under `exec/`, so a new file joins the build by existing. */
export function agentSourceRoot(): string {
	return fileURLToPath(new URL('../exec/', import.meta.url))
}

export async function readAgentSources(root: string = agentSourceRoot()): Promise<AgentSource[]> {
	const sources: AgentSource[] = []
	await collect(root, root, sources)
	return sources.sort((left, right) => left.name.localeCompare(right.name))
}

async function collect(root: string, directory: string, sources: AgentSource[]): Promise<void> {
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		const target = path.join(directory, entry.name)
		if (entry.isDirectory()) {
			await collect(root, target, sources)
			continue
		}
		if (!entry.name.toLowerCase().endsWith('.java')) continue
		const name = path.relative(root, target).split(path.sep).join('/')
		sources.push({ name, text: await readFile(target, 'utf8') })
	}
}

/** What one call needs from the build. */
export interface AgentBuild {
	/** the jar to load into the game */
	jar: string
	fingerprint: string
	/** whether this call compiled it */
	built: boolean
	/** the compiler used, when it built */
	javac?: string
	/** the tail of the compiler and packer output, when it built */
	output?: string
}

/**
 * Make sure the agent jar for the current sources exists, and build it otherwise.
 *
 * A missing JDK is an error with the step named: the snippet itself needs a
 * compiler only inside the game, but the agent has to be built here first.
 */
export async function ensureAgent(dataDir: string, java: string, signal?: AbortSignal): Promise<AgentBuild> {
	const sources = await readAgentSources()
	if (sources.length === 0) throw new Error(`no agent sources under ${agentSourceRoot()}`)
	const fingerprint = sourceFingerprint(sources)
	const jar = agentJarPath(dataDir, fingerprint)
	if (await exists(jar)) return { jar, fingerprint, built: false }

	const javac = await resolveTool('javac', java)
	const jarTool = await resolveTool('jar', java)
	const dir = execDir(dataDir)
	await mkdir(dir, { recursive: true })
	const work = await mkdtemp(path.join(dir, 'build-'))
	try {
		const classes = path.join(work, 'classes')
		await mkdir(classes)
		const sourceFiles = sources.map((source) => path.join(agentSourceRoot(), ...source.name.split('/')))
		const compiled = await run(
			javac,
			['--release', '17', '-encoding', 'UTF-8', '-proc:none', '-nowarn', '-d', classes, ...sourceFiles],
			signal,
		)
		const manifest = path.join(work, 'MANIFEST.MF')
		await writeFile(manifest, agentManifest(), 'utf8')
		const packed = path.join(work, 'agent.jar')
		const packedRun = await run(
			jarTool,
			['--create', '--file', packed, '--manifest', manifest, '-C', classes, '.'],
			signal,
		)
		await rename(packed, jar)
		await removeOlderJars(dir, path.basename(jar))
		return { jar, fingerprint, built: true, javac, output: [compiled, packedRun].filter(Boolean).join('\n') }
	} finally {
		await rm(work, { recursive: true, force: true }).catch(() => {})
	}
}

async function removeOlderJars(dir: string, keep: string): Promise<void> {
	const entries = await readdir(dir).catch(() => [] as string[])
	for (const entry of entries) {
		if (!entry.startsWith('agent-') || !entry.endsWith('.jar') || entry === keep) continue
		// A jar a running game loaded may be locked on Windows; an orphan is harmless.
		await rm(path.join(dir, entry), { force: true }).catch(() => {})
	}
}

/** The JDK tool next to the chosen java, falling back to PATH. */
async function resolveTool(tool: string, java: string): Promise<string> {
	const candidates = java === 'java' ? [tool] : [path.join(path.dirname(java), `${tool}${EXECUTABLE_SUFFIX}`), tool]
	for (const candidate of candidates) {
		if (candidate === tool) return candidate
		try {
			await access(candidate)
			return candidate
		} catch {
			continue
		}
	}
	throw new Error(`no ${tool} next to ${java} and none on PATH: a full JDK is needed to build the exec agent`)
}

async function run(file: string, args: readonly string[], signal?: AbortSignal): Promise<string> {
	try {
		const { stdout, stderr } = await execFileAsync(file, args, {
			timeout: BUILD_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER,
			windowsHide: true,
			...(signal ? { signal } : {}),
		})
		return `${stdout}\n${stderr}`.trim()
	} catch (error) {
		if (signal?.aborted) throw error
		const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string }
		const output = `${failure.stdout ?? ''}\n${failure.stderr ?? failure.message ?? ''}`.trim()
		throw new Error(`${path.basename(file)} failed (exit ${failure.code ?? '?'}): ${output}`)
	}
}

async function exists(file: string): Promise<boolean> {
	try {
		await stat(file)
		return true
	} catch {
		return false
	}
}
