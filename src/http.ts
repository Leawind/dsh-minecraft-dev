import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const USER_AGENT = 'dsh-minecraft-dev (https://github.com/Leawind/dsh-minecraft-dev)'

export interface FetchOptions {
	/** Cache file name; the response is reused while it is younger than `maxAgeMs`. */
	cacheName?: string
	maxAgeMs?: number
	timeoutMs?: number
	/** The tool call's cancellation signal. */
	signal?: AbortSignal
}

interface CacheEntry {
	at: number
	body: unknown
}

/**
 * Machine-level cache directory. It holds public data keyed by version id and
 * never holds anything about a user's project.
 */
export function cacheDir(): string {
	if (process.env.DSH_MC_CACHE) return process.env.DSH_MC_CACHE
	const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
	return path.join(home, 'cache', 'minecraft-dev')
}

async function readCache(name: string, maxAgeMs?: number): Promise<unknown> {
	try {
		const raw = await readFile(path.join(cacheDir(), name), 'utf8')
		const entry = JSON.parse(raw) as CacheEntry
		if (typeof entry.at !== 'number') return undefined
		if (maxAgeMs !== undefined && Date.now() - entry.at > maxAgeMs) return undefined
		return entry.body
	} catch {
		return undefined
	}
}

async function writeCache(name: string, body: unknown): Promise<void> {
	try {
		await mkdir(cacheDir(), { recursive: true })
		await writeFile(path.join(cacheDir(), name), JSON.stringify({ at: Date.now(), body }))
	} catch {
		// The cache is an optimization; an unwritable directory never fails a call.
	}
}

/** Fetch JSON with an optional on-disk cache. */
export async function fetchJson<T>(url: string, options: FetchOptions = {}): Promise<T> {
	const { cacheName, maxAgeMs, timeoutMs = 20_000, signal } = options
	if (cacheName) {
		const cached = await readCache(cacheName, maxAgeMs)
		if (cached !== undefined) return cached as T
	}

	const deadline = AbortSignal.timeout(timeoutMs)
	let response: Response
	try {
		response = await fetch(url, {
			headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
			signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
		})
	} catch (error) {
		// Cancellation is the caller's decision, not a transport failure.
		if (signal?.aborted) throw error
		const reason = error instanceof Error ? error.message : String(error)
		throw new Error(`request to ${url} failed: ${reason}`, { cause: error })
	}
	if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`)

	const body = (await response.json()) as T
	if (cacheName) await writeCache(cacheName, body)
	return body
}
