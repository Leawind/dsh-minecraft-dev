/**
 * Multiplayer test environments: one server recipe, one client recipe, and a
 * roster of player identities that can join while the server keeps running.
 *
 * The environment file is a workspace recipe; identities are workspace data
 * managed by the service. Neither is inferred from the project.
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { validateConfigId } from './runs.ts'

/** One environment definition, with the id and workspace supplied by its file. */
export interface RunEnvironment {
	id: string
	workspace: string
	description?: string
	/** config id of the dedicated server this environment owns */
	server?: string
	/** config id used when a player joins */
	client?: string
	/** host[:port] clients connect to; the port is also the server's listen port */
	address?: string
}

/** The fields one environment file stores; its id and workspace come from the file. */
export type RunEnvironmentFile = Omit<RunEnvironment, 'id' | 'workspace'>

const ENVIRONMENT_FIELDS = new Set(['description', 'server', 'client', 'address'])

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textField(value: unknown, field: string): { value?: string; error?: string } {
	if (value === undefined) return {}
	if (typeof value !== 'string') return { error: `${field} must be a string` }
	return { value: value.trim() }
}

/** Split the address clients use into a host and a port, defaulting to 25565. */
export function parseServerAddress(raw: string): { host: string; port: number } | undefined {
	const value = raw.trim()
	if (value === '' || /\s/.test(value) || value.includes('/')) return undefined
	let host = value
	let portText: string | undefined
	const bracketed = /^\[([^\]]+)\](?::(.*))?$/.exec(value)
	if (bracketed !== null) {
		host = bracketed[1] as string
		portText = bracketed[2]
	} else {
		const colons = value.split(':').length - 1
		if (colons > 1) return undefined
		if (colons === 1) {
			const separator = value.indexOf(':')
			host = value.slice(0, separator)
			portText = value.slice(separator + 1)
		}
	}
	if (host === '') return undefined
	if (portText === '') return undefined
	const port = portText === undefined ? 25565 : Number(portText)
	if (!/^\d+$/.test(portText ?? '25565') || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
	return { host, port }
}

/**
 * Validate the body of one environment file. A client environment needs an
 * address because joining is its only action; a server-only environment does not.
 */
export function validateEnvironmentFile(raw: unknown): { environment?: RunEnvironmentFile; error?: string } {
	if (!isRecord(raw)) return { error: 'environment must be an object' }
	for (const key of Object.keys(raw)) {
		if (key === 'id') return { error: 'id belongs to the file name, not the environment file' }
		if (key === 'workspace') return { error: 'workspace belongs to the environment directory, not the file' }
		if (!ENVIRONMENT_FIELDS.has(key)) return { error: `unknown field "${key}"` }
	}

	const description = textField(raw.description, 'description')
	if (description.error !== undefined) return { error: description.error }
	const server = textField(raw.server, 'server')
	if (server.error !== undefined) return { error: server.error }
	const client = textField(raw.client, 'client')
	if (client.error !== undefined) return { error: client.error }
	const address = textField(raw.address, 'address')
	if (address.error !== undefined) return { error: address.error }

	for (const [field, id] of [
		['server', server.value],
		['client', client.value],
	] as const) {
		if (id === undefined || id === '') continue
		const checked = validateConfigId(id)
		if (checked.id === undefined) return { error: `${field}: ${checked.error}` }
	}
	if (!server.value && !client.value) return { error: 'either server or client is required' }
	if (address.value !== undefined && address.value !== '' && parseServerAddress(address.value) === undefined) {
		return { error: `address must be host or host:port, got "${address.value}"` }
	}
	if (client.value && (!address.value || address.value === '')) {
		return { error: 'address is required when client is set' }
	}

	return {
		environment: {
			...(description.value ? { description: description.value } : {}),
			...(server.value ? { server: server.value } : {}),
			...(client.value ? { client: client.value } : {}),
			...(address.value ? { address: address.value } : {}),
		},
	}
}

/** The workspace directory that holds environment definitions. */
export function environmentsDir(workspace: string): string {
	return path.join(workspace, '.dsh', 'minecraft-dev', 'environments')
}

export function environmentFile(workspace: string, id: string): string {
	return path.join(environmentsDir(workspace), `${id}.json`)
}

function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function parseEnvironmentText(file: string, raw: string, id: string, workspace: string): RunEnvironment {
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (error) {
		throw new Error(`invalid environment ${file}: not valid JSON: ${reasonOf(error)}`)
	}
	const validated = validateEnvironmentFile(parsed)
	if (validated.environment === undefined) {
		throw new Error(`invalid environment ${file}: ${validated.error ?? 'invalid environment'}`)
	}
	return { ...validated.environment, id, workspace }
}

/** Read one environment by its file name stem. */
export async function readEnvironment(workspace: string, id: string): Promise<RunEnvironment | undefined> {
	const checked = validateConfigId(id)
	if (checked.id === undefined) {
		throw new Error(`invalid environment file name ${environmentFile(workspace, id)}: ${checked.error}`)
	}
	const file = environmentFile(workspace, id)
	let raw: string
	try {
		raw = await readFile(file, 'utf8')
	} catch (error) {
		if (isMissing(error)) return undefined
		throw new Error(`cannot read environment ${file}: ${reasonOf(error)}`)
	}
	return parseEnvironmentText(file, raw, id, workspace)
}

/** Read every environment in a workspace; malformed files fail loudly. */
export async function readEnvironments(workspace: string): Promise<RunEnvironment[]> {
	const dir = environmentsDir(workspace)
	let files: string[]
	try {
		files = (await readdir(dir, { withFileTypes: true })).map((entry) => entry.name)
	} catch (error) {
		if (isMissing(error)) return []
		throw new Error(`cannot read environment directory ${dir}: ${reasonOf(error)}`)
	}
	files.sort((left, right) => left.localeCompare(right))
	const environments: RunEnvironment[] = []
	for (const name of files) {
		const file = path.join(dir, name)
		const stats = await stat(file).catch((error: unknown) => {
			throw new Error(`cannot read environment ${file}: ${reasonOf(error)}`)
		})
		if (!stats.isFile()) throw new Error(`invalid environment entry ${file}: not a regular file`)
		if (!name.endsWith('.json')) throw new Error(`invalid environment file name ${file}: file name must be "<id>.json"`)
		const id = name.slice(0, -'.json'.length)
		const checked = validateConfigId(id)
		if (checked.id === undefined) throw new Error(`invalid environment file name ${file}: ${checked.error}`)
		let raw: string
		try {
			raw = await readFile(file, 'utf8')
		} catch (error) {
			throw new Error(`cannot read environment ${file}: ${reasonOf(error)}`)
		}
		environments.push(parseEnvironmentText(file, raw, id, workspace))
	}
	return environments
}

/** Whether a string can be a Minecraft player name and therefore an identity. */
export function validPlayerName(value: string): boolean {
	return /^[A-Za-z0-9_]{1,16}$/.test(value)
}

/** Normalize and validate one identity name. */
export function normalizePlayerName(value: string): string | undefined {
	const name = value.trim()
	return validPlayerName(name) ? name : undefined
}

/** The file that remembers identities used in one environment. */
export function playersFile(workspace: string, environmentId: string): string {
	return path.join(workspace, '.dsh', 'minecraft-dev', 'identities', `${environmentId}.json`)
}

function parsePlayersText(file: string, raw: string): string[] {
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (error) {
		throw new Error(`invalid identities ${file}: not valid JSON: ${reasonOf(error)}`)
	}
	if (!isRecord(parsed) || !Array.isArray(parsed['players'])) {
		throw new Error(`invalid identities ${file}: expected {"players": string[]}`)
	}
	const players: string[] = []
	for (const entry of parsed['players']) {
		if (typeof entry !== 'string') throw new Error(`invalid identities ${file}: players must be strings`)
		const name = normalizePlayerName(entry)
		if (name === undefined) throw new Error(`invalid identities ${file}: "${entry}" is not a player name`)
		if (!players.includes(name)) players.push(name)
	}
	return players
}

/** The identities already used in one environment. */
export async function readPlayers(workspace: string, environmentId: string): Promise<string[]> {
	const checked = validateConfigId(environmentId)
	if (checked.id === undefined) throw new Error(`invalid environment id: ${checked.error}`)
	const file = playersFile(workspace, environmentId)
	let raw: string
	try {
		raw = await readFile(file, 'utf8')
	} catch (error) {
		if (isMissing(error)) return []
		throw new Error(`cannot read identities ${file}: ${reasonOf(error)}`)
	}
	return parsePlayersText(file, raw)
}

/** Add an identity to the roster if it is not already there, returning the roster. */
export async function rememberPlayer(workspace: string, environmentId: string, identity: string): Promise<string[]> {
	const name = normalizePlayerName(identity)
	if (name === undefined) throw new Error(`invalid player identity "${identity}": use 1-16 letters, digits or "_"`)
	const file = playersFile(workspace, environmentId)
	return withRosterLock(file, async () => {
		const players = await readPlayers(workspace, environmentId)
		if (players.includes(name)) return players
		const next = [...players, name]
		await mkdir(path.dirname(file), { recursive: true })
		await writeFile(file, `${JSON.stringify({ players: next }, null, '\t')}\n`, 'utf8')
		return next
	})
}

/** Two identities joining at once must not overwrite each other's roster entry. */
const rosterQueues = new Map<string, Promise<void>>()

async function withRosterLock<T>(file: string, action: () => Promise<T>): Promise<T> {
	const previous = rosterQueues.get(file) ?? Promise.resolve()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const tail = previous.then(() => gate)
	rosterQueues.set(file, tail)
	await previous
	try {
		return await action()
	} finally {
		release()
		if (rosterQueues.get(file) === tail) rosterQueues.delete(file)
	}
}
