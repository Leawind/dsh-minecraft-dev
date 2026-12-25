/**
 * Facts about a Minecraft: Java Edition version that mod development decisions
 * depend on. Pure functions only: no network, no filesystem.
 */

export type VersionType = 'release' | 'snapshot' | 'old_beta' | 'old_alpha'

export interface VersionFacts {
	id: string
	type: VersionType
	released: string
	obfuscated: boolean
	java_major: number
	java_component: string
}

/**
 * The release that ended obfuscation: every version published from it onward
 * ships unobfuscated code, and none before it does.
 */
export const UNOBFUSCATED_FROM = '26.1'

function downloadsOf(versionJson: unknown): Record<string, unknown> {
	const version = versionJson as { downloads?: unknown } | null | undefined
	const downloads = version?.downloads
	return downloads !== null && typeof downloads === 'object' ? (downloads as Record<string, unknown>) : {}
}

/**
 * Whether the version document publishes official mappings. Mojang ships them
 * only while the game is obfuscated, so their presence decides the question
 * outright; their absence does not, because releases up to 1.8.9 predate the
 * mappings download.
 */
export function hasPublishedMappings(versionJson: unknown): boolean {
	return 'client_mappings' in downloadsOf(versionJson)
}

/**
 * Whether a version ships obfuscated code, from two first-party signals: the
 * version document's mappings, and its release time against the release that
 * ended obfuscation.
 *
 * Version ids cannot answer this: the manifest carries week-numbered snapshots
 * from both eras (25w46a is obfuscated, 26w14a is not), so a prefix test on the
 * id reports the 1.x-era ones as unobfuscated.
 *
 * A version whose release time is missing counts as obfuscated: a developer
 * then needs mappings and must not be told otherwise.
 */
export function isObfuscated(versionJson: unknown, releasedAt: string, unobfuscatedFromAt: string): boolean {
	if (hasPublishedMappings(versionJson)) return true
	if (!releasedAt || !unobfuscatedFromAt) return true
	return releasedAt < unobfuscatedFromAt
}

/** Java major version stated by a Mojang version document, or 0 when absent. */
export function javaMajorOf(versionJson: unknown): number {
	const version = versionJson as { javaVersion?: { majorVersion?: unknown } } | null | undefined
	const major = version?.javaVersion?.majorVersion
	return typeof major === 'number' && Number.isInteger(major) ? major : 0
}

/** Human-readable one-line summary used by the tool renderer. */
export function describeVersion(facts: VersionFacts): string {
	const era = facts.obfuscated ? 'obfuscated, needs mappings' : 'unobfuscated, no mappings or remapping'
	return `${facts.id} (${facts.released}) — Java ${facts.java_major || '?'}, ${era}`
}
