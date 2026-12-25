/**
 * Loading of the skills that travel inside this package. Pure functions only:
 * the caller supplies the directory, nothing reads configuration or state.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

export interface SkillDocument {
	name: string
	description: string
	content: string
}

export interface LoadedSkill extends SkillDocument {
	path: string
	directory: string
}

const DELIMITER = '---'
const FIELD = /^([A-Za-z][\w-]*):[ \t]*(.*)$/

function unquote(value: string): string {
	const trimmed = value.trim()
	if (trimmed.length >= 2) {
		const first = trimmed[0]
		const last = trimmed[trimmed.length - 1]
		if ((first === '"' || first === "'") && first === last) return trimmed.slice(1, -1)
	}
	return trimmed
}

/**
 * Reads a `SKILL.md` document: a YAML frontmatter block holding the routing
 * fields, then the Markdown body the loader hands to the model. A document
 * missing any of the three fields is not a skill, so it parses to undefined.
 */
export function parseSkillDocument(markdown: string): SkillDocument | undefined {
	const lines = markdown.split(/\r?\n/)
	if (lines[0]?.trim() !== DELIMITER) return undefined
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === DELIMITER)
	if (end < 0) return undefined

	const fields = new Map<string, string>()
	for (const line of lines.slice(1, end)) {
		const match = FIELD.exec(line)
		if (match) fields.set(match[1], unquote(match[2]))
	}

	const name = fields.get('name') ?? ''
	const description = fields.get('description') ?? ''
	const content = lines
		.slice(end + 1)
		.join('\n')
		.trim()
	if (!name || !description || !content) return undefined
	return { name, description, content }
}

/**
 * Every skill directory under `root`, sorted by name. A directory without a
 * readable `SKILL.md`, or one whose frontmatter is incomplete, is skipped: the
 * registrar takes what it can address rather than failing as a whole.
 */
export function loadSkills(root: string): LoadedSkill[] {
	const skills: LoadedSkill[] = []
	let entries
	try {
		entries = readdirSync(root, { withFileTypes: true })
	} catch {
		return skills
	}

	for (const entry of entries) {
		if (!entry.isDirectory()) continue
		const directory = path.join(root, entry.name)
		const file = path.join(directory, 'SKILL.md')
		if (!existsSync(file)) continue
		let markdown: string
		try {
			markdown = readFileSync(file, 'utf8')
		} catch {
			continue
		}
		const parsed = parseSkillDocument(markdown)
		if (!parsed) continue
		skills.push({ ...parsed, path: file, directory })
	}

	return skills.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * Where a skill came from, as the registry labels it. These travel inside the
 * package, which the registry calls `bundled`; the field is not optional there,
 * and a registration without it fails on read rather than on write.
 */
export type SkillSource = 'bundled'

/** The slice of the skill registry this package registers into. */
export interface SkillRegistrar {
	register(skill: {
		name: string
		description: string
		content: string
		source: SkillSource
		path?: string
		resourceBase?: { kind: 'directory'; path: string }
	}): unknown
}

/** Registers every readable skill under `root`; returns how many were found. */
export function registerSkills(registrar: SkillRegistrar, root: string): number {
	const skills = loadSkills(root)
	for (const skill of skills) {
		registrar.register({
			name: skill.name,
			description: skill.description,
			content: skill.content,
			source: 'bundled',
			path: skill.path,
			resourceBase: { kind: 'directory', path: skill.directory },
		})
	}
	return skills.length
}
