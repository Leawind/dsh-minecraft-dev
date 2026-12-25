/**
 * Parsing of `java -version` output. Pure functions only.
 */

export interface JavaBanner {
	version: string
	major: number
	bits: number
	vendor: string
}

/**
 * Reads the version, architecture, and vendor from the combined stdout and
 * stderr of `java -version`.
 */
export function parseJavaVersion(output: string): JavaBanner | undefined {
	const match = /version "([^"]+)"/.exec(output)
	if (!match) return undefined
	const version = match[1]
	const legacy = /^1\.(\d+)/.exec(version)
	const major = legacy ? Number(legacy[1]) : Number.parseInt(version, 10)
	if (!Number.isInteger(major) || major <= 0) return undefined
	const bits = /(\d+)-Bit/.exec(output)
	return { version, major, bits: bits ? Number(bits[1]) : 0, vendor: detectVendor(output) }
}

/** Names the vendor when the banner states one. */
export function detectVendor(output: string): string {
	if (/GraalVM/i.test(output)) return 'GraalVM'
	if (/Temurin/i.test(output)) return 'Eclipse Temurin'
	if (/Corretto/i.test(output)) return 'Amazon Corretto'
	if (/Zulu/i.test(output)) return 'Azul Zulu'
	if (/BellSoft|Liberica/i.test(output)) return 'BellSoft Liberica'
	if (/Semeru|IBM/i.test(output)) return 'IBM Semeru'
	if (/JetBrains/i.test(output)) return 'JetBrains'
	if (/Microsoft/i.test(output)) return 'Microsoft'
	if (/OpenJDK/i.test(output)) return 'OpenJDK'
	if (/Java\(TM\)/.test(output)) return 'Oracle'
	return 'unknown'
}

/** Newest major first, then newest patch first. */
export function compareByNewest(a: { major: number; version: string }, b: { major: number; version: string }): number {
	if (a.major !== b.major) return b.major - a.major
	return b.version.localeCompare(a.version, undefined, { numeric: true })
}
