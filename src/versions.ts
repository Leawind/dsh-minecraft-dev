import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
	describeVersion,
	isObfuscated,
	javaMajorOf,
	UNOBFUSCATED_FROM,
	type VersionFacts,
	type VersionType,
} from './facts.ts'
import { fetchJson } from './http.ts'
import type { ToolGate } from './activation.ts'

const MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
const MANIFEST_MAX_AGE_MS = 10 * 60_000
const VERSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000
const VERSION_TYPES = ['release', 'snapshot', 'old_beta', 'old_alpha'] as const

export interface VersionEntry {
	id: string
	type: VersionType
	url: string
	releaseTime?: string
}

interface Manifest {
	latest: { release: string; snapshot: string }
	versions: VersionEntry[]
}

interface MojangVersion {
	javaVersion?: { component?: string; majorVersion?: number }
	downloads?: Record<string, unknown>
}

const schema = <T extends ValueSchemaSpec>(spec: T): T => spec

const VERSION_FACTS_SCHEMA = schema({
	type: 'object',
	additionalProperties: false,
	properties: {
		id: { type: 'string', required: true },
		type: { type: 'string', required: true, enum: VERSION_TYPES },
		released: { type: 'string', required: true },
		obfuscated: { type: 'boolean', required: true },
		java_major: { type: 'integer', required: true },
		java_component: { type: 'string', required: true },
	},
})

const OUTPUT_SCHEMA = schema({
	type: 'object',
	additionalProperties: false,
	properties: {
		latest: {
			type: 'object',
			required: true,
			additionalProperties: false,
			properties: {
				release: { ...VERSION_FACTS_SCHEMA, required: true },
				snapshot: { ...VERSION_FACTS_SCHEMA, required: true },
			},
		},
		versions: { type: 'array', required: true, items: VERSION_FACTS_SCHEMA },
	},
})

async function loadManifest(signal?: AbortSignal): Promise<Manifest> {
	return fetchJson<Manifest>(MANIFEST_URL, {
		cacheName: 'version-manifest.json',
		maxAgeMs: MANIFEST_MAX_AGE_MS,
		signal,
	})
}

function findEntry(manifest: Manifest, versionId: string): VersionEntry {
	const entry = manifest.versions?.find((candidate) => candidate.id === versionId)
	if (!entry) {
		throw new Error(
			`unknown Minecraft version "${versionId}"; call mc_versions without a version to see the current releases`,
		)
	}
	return entry
}

/**
 * Release time of the version that ended obfuscation, taken from the manifest
 * so the era boundary stays a first-party fact rather than a hardcoded date.
 */
function unobfuscatedFromAt(manifest: Manifest): string {
	const entry = manifest.versions?.find((candidate) => candidate.id === UNOBFUSCATED_FROM)
	if (!entry?.releaseTime) {
		throw new Error(
			`the version manifest no longer lists ${UNOBFUSCATED_FROM}, so the obfuscation era cannot be determined`,
		)
	}
	return entry.releaseTime
}

async function versionFacts(entry: VersionEntry, cutoffAt: string, signal?: AbortSignal): Promise<VersionFacts> {
	const json = await fetchJson<MojangVersion>(entry.url, {
		cacheName: `version-${entry.id}.json`,
		maxAgeMs: VERSION_MAX_AGE_MS,
		signal,
	})
	return {
		id: entry.id,
		type: entry.type,
		released: String(entry.releaseTime ?? '').slice(0, 10),
		obfuscated: isObfuscated(json, entry.releaseTime ?? '', cutoffAt),
		java_major: javaMajorOf(json),
		java_component: typeof json.javaVersion?.component === 'string' ? json.javaVersion.component : '',
	}
}

/** Facts for one exact version, from the official manifest and its version document. */
export async function factsFor(versionId: string, signal?: AbortSignal): Promise<VersionFacts> {
	const manifest = await loadManifest(signal)
	return versionFacts(findEntry(manifest, versionId), unobfuscatedFromAt(manifest), signal)
}

/** The Java major version the given Minecraft version runs on; 0 when unstated. */
export async function requiredJavaMajor(versionId: string, signal?: AbortSignal): Promise<number> {
	const facts = await factsFor(versionId, signal)
	return facts.java_major
}

export function registerVersionTools(ctx: Context, when: ToolGate): void {
	ctx.tools.register(
		defineTool({
			name: 'mc_versions',
			description: 'Minecraft: Java Edition versions with the Java major they require and whether they are obfuscated.',
			parameters: {
				version: {
					type: 'string',
					description:
						'Exact version id such as 26.3 or 26.4-pre-1. Omit to report the latest release, the latest snapshot, and recent releases.',
				},
				count: {
					type: 'number',
					description: 'How many recent releases to list when version is omitted (default 3, max 20).',
				},
			},
			isConcurrencySafe: () => true,
			output: {
				schema: OUTPUT_SCHEMA,
				render(_args, value) {
					const lines = [
						`latest release: ${describeVersion(value.latest.release)}`,
						`latest snapshot: ${describeVersion(value.latest.snapshot)}`,
					]
					if (value.versions.length > 0) {
						lines.push('', 'versions:')
						for (const facts of value.versions) lines.push(`  ${describeVersion(facts)}`)
					}
					return [{ type: 'text', text: lines.join('\n') }]
				},
			},
			async execute(args, exec) {
				exec.signal.throwIfAborted()
				const manifest = await loadManifest(exec.signal)
				const cutoffAt = unobfuscatedFromAt(manifest)
				const releaseEntry = findEntry(manifest, manifest.latest.release)
				const snapshotId = manifest.latest.snapshot || manifest.versions?.[0]?.id
				const snapshotEntry = findEntry(manifest, snapshotId)

				const [release, snapshot] = await Promise.all([
					versionFacts(releaseEntry, cutoffAt, exec.signal),
					versionFacts(snapshotEntry, cutoffAt, exec.signal),
				])

				const requested = typeof args.version === 'string' ? args.version.trim() : ''
				if (requested) {
					return {
						latest: { release, snapshot },
						versions: [await versionFacts(findEntry(manifest, requested), cutoffAt, exec.signal)],
					}
				}

				const rawCount = Number.isFinite(args.count) ? Math.trunc(args.count as number) : 3
				const count = Math.min(Math.max(rawCount, 1), 20)
				const recent = manifest.versions.filter((entry) => entry.type === 'release').slice(0, count)
				const versions = await Promise.all(recent.map((entry) => versionFacts(entry, cutoffAt, exec.signal)))
				return { latest: { release, snapshot }, versions }
			},
		}),
		{ when },
	)
}
