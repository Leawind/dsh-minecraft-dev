import { execFile } from 'node:child_process'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { compareByNewest, parseJavaVersion } from './banner.ts'
import { standardRoots } from './roots.ts'
import { requiredJavaMajor } from './versions.ts'
import type { ToolGate } from './activation.ts'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number; windowsHide?: boolean; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>

const JAVA_BIN = process.platform === 'win32' ? 'java.exe' : 'java'
const PROBE_TIMEOUT_MS = 8_000
const MAX_SCANNED_DIRECTORIES = 4_000
const MAX_RUNTIMES = 24
const MAX_PARALLEL_PROBES = 8

export interface JavaRuntime {
	path: string
	version: string
	major: number
	bits: number
	vendor: string
	source: string
}

interface Candidate {
	path: string
	source: string
}

interface ScanBudget {
	remaining: number
}

const schema = <T extends ValueSchemaSpec>(spec: T): T => spec

const RUNTIME_SCHEMA = schema({
	type: 'object',
	additionalProperties: false,
	properties: {
		path: { type: 'string', required: true },
		version: { type: 'string', required: true },
		major: { type: 'integer', required: true },
		bits: { type: 'integer', required: true },
		vendor: { type: 'string', required: true },
		source: { type: 'string', required: true },
	},
})

const OUTPUT_SCHEMA = schema({
	type: 'object',
	additionalProperties: false,
	properties: {
		runtimes: { type: 'array', required: true, items: RUNTIME_SCHEMA },
		target: {
			type: 'object',
			additionalProperties: false,
			properties: {
				mc_version: { type: 'string', required: true },
				required_java_major: { type: 'integer', required: true },
				compatible: { type: 'array', required: true, items: { type: 'string' } },
				recommended: { type: 'string', required: true },
			},
		},
		warnings: { type: 'array', required: true, items: { type: 'string' } },
	},
})

async function isFile(candidate: string): Promise<boolean> {
	try {
		return (await stat(candidate)).isFile()
	} catch {
		return false
	}
}

async function isDirectory(candidate: string): Promise<boolean> {
	try {
		return (await stat(candidate)).isDirectory()
	} catch {
		return false
	}
}

function javaCandidatesIn(dir: string): string[] {
	return [
		path.join(dir, JAVA_BIN),
		path.join(dir, 'bin', JAVA_BIN),
		path.join(dir, 'Contents', 'Home', 'bin', JAVA_BIN),
	]
}

async function collectFromRoot(
	root: string,
	depth: number,
	source: string,
	budget: ScanBudget,
	found: Candidate[],
): Promise<void> {
	const queue: Array<{ dir: string; level: number }> = [{ dir: root, level: 0 }]
	while (queue.length > 0) {
		if (budget.remaining <= 0) return
		budget.remaining -= 1
		const { dir, level } = queue.shift() as { dir: string; level: number }
		for (const candidate of javaCandidatesIn(dir)) {
			if (await isFile(candidate)) found.push({ path: candidate, source })
		}
		if (level >= depth) continue
		let entries
		try {
			entries = await readdir(dir, { withFileTypes: true })
		} catch {
			continue
		}
		for (const entry of entries) {
			if (entry.isDirectory()) queue.push({ dir: path.join(dir, entry.name), level: level + 1 })
		}
	}
}

/** Collects candidate `java` executables from environment variables, PATH, and standard roots. */
export async function discoverJavaPaths(extraRoots: string[]): Promise<Candidate[]> {
	const found: Candidate[] = []
	const budget: ScanBudget = { remaining: MAX_SCANNED_DIRECTORIES }

	for (const variable of ['JAVA_HOME', 'JAVA_ROOT', 'JDK_HOME', 'JRE_HOME'] as const) {
		const dir = process.env[variable]
		if (dir) await collectFromRoot(dir, 1, variable, budget, found)
	}

	const pathValue = process.env.PATH || process.env.Path || ''
	for (const dir of pathValue.split(path.delimiter)) {
		if (dir) await collectFromRoot(dir, 0, 'PATH', budget, found)
	}

	for (const root of standardRoots()) {
		if (await isDirectory(root)) await collectFromRoot(root, 2, 'installed', budget, found)
	}

	for (const root of extraRoots) {
		if (await isDirectory(root)) await collectFromRoot(root, 2, 'requested', budget, found)
	}

	return found
}

function normalizePath(candidate: string): string {
	const resolved = path.resolve(candidate)
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Drops duplicates that resolve to the same file, keeping the first source seen. */
export async function dedupe(entries: Candidate[]): Promise<Candidate[]> {
	const seen = new Set<string>()
	const result: Candidate[] = []
	for (const entry of entries) {
		let key: string
		try {
			key = normalizePath(await realpath(entry.path))
		} catch {
			continue
		}
		if (seen.has(key)) continue
		seen.add(key)
		result.push({ path: entry.path, source: entry.source })
	}
	return result
}

async function probe(entry: Candidate, signal?: AbortSignal): Promise<JavaRuntime | undefined> {
	try {
		const { stdout, stderr } = await execFileAsync(entry.path, ['-version'], {
			timeout: PROBE_TIMEOUT_MS,
			windowsHide: true,
			maxBuffer: 1 << 20,
			...(signal ? { signal } : {}),
		})
		const parsed = parseJavaVersion(`${stderr}\n${stdout}`)
		if (!parsed) return undefined
		return { path: entry.path, ...parsed, source: entry.source }
	} catch (error) {
		// Cancellation is the caller's decision; a runtime that simply fails to
		// start is skipped.
		if (signal?.aborted) throw error
		return undefined
	}
}

async function mapLimit<T, R>(items: readonly T[], limit: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length)
	let index = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (index < items.length) {
			const current = index
			index += 1
			results[current] = await mapper(items[current])
		}
	})
	await Promise.all(workers)
	return results
}

function findRuntimeUnder(runtimes: JavaRuntime[], dir: string): JavaRuntime | undefined {
	const prefix = normalizePath(path.join(dir, 'bin'))
	return runtimes.find((runtime) => normalizePath(runtime.path).startsWith(prefix))
}

function buildWarnings(
	runtimes: JavaRuntime[],
	target: { mc_version: string; required_java_major: number; compatible: string[] } | undefined,
	extra: string[],
): string[] {
	const warnings = [...extra]
	const javaHome = process.env.JAVA_HOME
	const javaHomeRuntime = javaHome ? findRuntimeUnder(runtimes, javaHome) : undefined
	const pathRuntime = runtimes.find((runtime) => runtime.source === 'PATH')

	if (javaHome && !javaHomeRuntime) {
		warnings.push(`JAVA_HOME points at ${javaHome}, which holds no java executable.`)
	}
	if (javaHomeRuntime && pathRuntime && javaHomeRuntime.major !== pathRuntime.major) {
		warnings.push(
			`JAVA_HOME provides Java ${javaHomeRuntime.major} (${javaHomeRuntime.path}) while PATH provides Java ${pathRuntime.major} (${pathRuntime.path}); Gradle and most JVM launchers resolve JAVA_HOME first.`,
		)
	}
	if (target) {
		if (target.compatible.length === 0) {
			warnings.push(
				`No installed runtime is Java ${target.required_java_major}, which Minecraft ${target.mc_version} requires.`,
			)
		} else if (javaHomeRuntime && javaHomeRuntime.major !== target.required_java_major) {
			warnings.push(
				`JAVA_HOME provides Java ${javaHomeRuntime.major}, but Minecraft ${target.mc_version} requires Java ${target.required_java_major}.`,
			)
		}
	}
	return warnings
}

export function registerJavaTools(ctx: Context, when: ToolGate): void {
	ctx.tools.register(
		defineTool({
			name: 'mc_java',
			description:
				'Java runtimes installed here, each confirmed by running it, and which one satisfies a Minecraft version' +
				String.fromCharCode(39) +
				's Java requirement.',
			parameters: {
				mc_version: {
					type: 'string',
					description:
						'Exact Minecraft version whose Java requirement should be checked, such as 26.3. Omit to only list installed runtimes.',
				},
				roots: {
					type: 'array',
					items: { type: 'string' },
					description: 'Extra directories to scan for JDKs; each is searched two levels deep.',
				},
			},
			isConcurrencySafe: () => true,
			output: {
				schema: OUTPUT_SCHEMA,
				render(_args, value) {
					const lines: string[] = []
					if (value.runtimes.length === 0) {
						lines.push('no Java runtime found')
					} else {
						lines.push('installed Java runtimes:')
						for (const runtime of value.runtimes) {
							const bits = runtime.bits ? `${runtime.bits}-bit` : 'unknown bits'
							lines.push(
								`  Java ${runtime.version} (${runtime.major}, ${bits}, ${runtime.vendor}) — ${runtime.path} [${runtime.source}]`,
							)
						}
					}
					if (value.target) {
						lines.push('')
						lines.push(
							`Minecraft ${value.target.mc_version} requires Java ${value.target.required_java_major}; ${value.target.compatible.length} installed runtime(s) match.`,
						)
						if (value.target.recommended) lines.push(`recommended: ${value.target.recommended}`)
					}
					if (value.warnings.length > 0) {
						lines.push('')
						for (const warning of value.warnings) lines.push(`warning: ${warning}`)
					}
					return [{ type: 'text', text: lines.join('\n') }]
				},
			},
			async execute(args, exec) {
				exec.signal.throwIfAborted()
				const extraRoots = Array.isArray(args.roots)
					? args.roots.filter((root): root is string => typeof root === 'string' && root.length > 0)
					: []

				const discovered = await discoverJavaPaths(extraRoots)
				const unique = await dedupe(discovered)
				const probed = await mapLimit(unique, MAX_PARALLEL_PROBES, (entry) => probe(entry, exec.signal))
				const runtimes = probed
					.filter((runtime): runtime is JavaRuntime => runtime !== undefined)
					.sort(compareByNewest)
					.slice(0, MAX_RUNTIMES)

				const extraWarnings: string[] = []
				let target:
					{ mc_version: string; required_java_major: number; compatible: string[]; recommended: string } | undefined
				const requestedVersion = typeof args.mc_version === 'string' ? args.mc_version.trim() : ''
				if (requestedVersion) {
					const required = await requiredJavaMajor(requestedVersion, exec.signal)
					if (required > 0) {
						const compatible = runtimes.filter((runtime) => runtime.major === required).map((runtime) => runtime.path)
						target = {
							mc_version: requestedVersion,
							required_java_major: required,
							compatible,
							recommended: compatible[0] ?? '',
						}
					} else {
						extraWarnings.push(`the version document for ${requestedVersion} states no Java requirement`)
					}
				}

				return {
					runtimes,
					...(target ? { target } : {}),
					warnings: buildWarnings(runtimes, target, extraWarnings),
				}
			},
		}),
		{ when },
	)
}
