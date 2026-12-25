/**
 * Run configurations live with the workspace they belong to, one file each
 * under `.dsh/minecraft-dev/runs/<id>.json`. The file name stem is the config
 * id and the file itself carries neither id nor absolute workspace path, so a
 * config can travel with the repository.
 *
 * Reading is fail-loud: an unreadable directory, an invalid file name, malformed
 * JSON or an invalid field value is reported with the file path instead of
 * being skipped.
 */

import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { validateConfigFile, validateConfigId, type RunConfig, type RunConfigFile } from './runs.ts'

/** The directory holding one workspace's config files. */
export function runsDir(workspace: string): string {
	return path.join(workspace, '.dsh', 'minecraft-dev', 'runs')
}

/** The file of one configuration: `<id>.json` under the runs directory. */
export function configFile(workspace: string, id: string): string {
	return path.join(runsDir(workspace), `${id}.json`)
}

/** One place under a workspace that keeps run configurations. */
export interface RunStore {
	/** The directory the configs belong to. */
	readonly workspace: string
	/** Its name as shown to the reader: '' for the workspace root itself. */
	readonly title: string
	/** How many configs it holds. */
	readonly count: number
	/** Path relative to the workspace, with '/' separators: '' for the root. */
	readonly relative: string
}

/**
 * Directories that are never a mod project, so the walk does not enter them.
 * `.dsh` is here because it holds this very store, not a project below it.
 */
const UNENTERED = new Set([
	'.dsh',
	'.git',
	'.gradle',
	'.idea',
	'node_modules',
	'build',
	'out',
	'target',
	'dist',
	'run',
	'runs',
])

/** How far below the workspace a store may sit when git cannot say where the checkouts are. */
const MAX_STORE_DEPTH = 2

/** Where the other checkouts of the same repository are; empty when it is not a git layout. */
export type WorktreeResolver = (workspace: string) => Promise<readonly string[]>

/**
 * Every store a workspace could mean, the root first.
 *
 * A checkout that keeps its branches as sibling worktrees (`main/`, `feat/`) is
 * the ordinary case here: the Session's directory is the repository top, while
 * the project that carries the configs sits in a worktree. git knows where those
 * are — beside the workspace, outside it, on another drive — so it is asked
 * first; the directory walk only answers for layouts git cannot describe (a
 * folder of separate clones).
 *
 * Both stay on this plugin's own state directory: nothing here reads build
 * files or guesses which directory is "the" project. A store whose config files
 * cannot be read is reported as an error naming the file, never as an empty
 * store.
 * @param workspace - absolute directory of the Session's workspace.
 * @param worktrees - resolves the repository's other checkouts, when they exist.
 * @returns the root store and every store found beyond it, each with its count.
 */
export async function discoverStores(workspace: string, worktrees?: WorktreeResolver): Promise<RunStore[]> {
	const root = await storeAt(workspace, '', '')
	const found = new Map<string, RunStore>()
	for (const dir of (await worktrees?.(workspace)) ?? []) {
		const key = storeKey(dir)
		if (key === storeKey(workspace) || found.has(key)) continue
		// Every checkout is listed, empty ones included: the picker is a navigator,
		// and a checkout with no configs yet is exactly where one gets created.
		found.set(key, await storeAt(dir, path.basename(dir), labelOf(workspace, dir)))
	}
	if (found.size > 0) return [root, ...found.values()]
	return [root, ...(await walkStores(workspace))]
}

/** A store that sits outside the workspace is named by its path; git may answer with one. */
function labelOf(workspace: string, dir: string): string {
	const relative = path.relative(workspace, dir)
	const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
	return inside ? relative.split(path.sep).join('/') : dir
}

/** Windows compares paths case-insensitively, so the de-duplication must too. */
function storeKey(dir: string): string {
	const resolved = path.resolve(dir)
	return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** The fallback for layouts git cannot describe: a bounded walk below the workspace. */
async function walkStores(workspace: string): Promise<RunStore[]> {
	const stores: RunStore[] = []
	const queue: Array<{ dir: string; relative: string; depth: number }> = [{ dir: workspace, relative: '', depth: 0 }]
	while (queue.length > 0) {
		const current = queue.shift()
		if (current === undefined) break
		if (current.depth >= MAX_STORE_DEPTH) continue
		let names: string[]
		try {
			const entries = await readdir(current.dir, { withFileTypes: true })
			names = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
		} catch {
			continue
		}
		for (const name of names.sort()) {
			if (UNENTERED.has(name) || name.startsWith('.')) continue
			const dir = path.join(current.dir, name)
			const relative = current.relative === '' ? name : `${current.relative}/${name}`
			const store = await storeAt(dir, name, relative)
			if (store.count > 0) stores.push(store)
			queue.push({ dir, relative, depth: current.depth + 1 })
		}
	}
	return stores
}

/** One candidate; errors in its config files propagate instead of counting as empty. */
async function storeAt(dir: string, title: string, relative: string): Promise<RunStore> {
	const count = (await readConfigs(dir)).length
	return { workspace: dir, title, count, relative }
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function parseConfigText(file: string, raw: string, id: string, workspace: string): RunConfig {
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch (error) {
		throw new Error(`invalid config ${file}: not valid JSON: ${reasonOf(error)}`)
	}
	const validated = validateConfigFile(parsed)
	if (validated.config === undefined) {
		throw new Error(`invalid config ${file}: ${validated.error ?? 'invalid config'}`)
	}
	return { ...validated.config, id, workspace }
}

/**
 * Read one configuration by its file name stem. Other files in the directory
 * are not read, so one bad file does not block starting a different config.
 * @param workspace - the workspace whose runs directory holds it.
 * @param id - the file name stem.
 * @returns the config, or undefined when no file has that name.
 */
export async function readConfig(workspace: string, id: string): Promise<RunConfig | undefined> {
	const checked = validateConfigId(id)
	if (checked.id === undefined) {
		throw new Error(`invalid config file name ${configFile(workspace, id)}: ${checked.error}`)
	}
	const file = configFile(workspace, id)
	let raw: string
	try {
		raw = await readFile(file, 'utf8')
	} catch (error) {
		if (isMissing(error)) return undefined
		throw new Error(`cannot read config ${file}: ${reasonOf(error)}`)
	}
	return parseConfigText(file, raw, id, workspace)
}

/**
 * Read every configuration in a workspace. Any invalid file fails the whole
 * read with its path and reason, so a page or a tree never shows an
 * incomplete list as if it were complete.
 */
export async function readConfigs(workspace: string): Promise<RunConfig[]> {
	const dir = runsDir(workspace)
	let files: string[]
	try {
		files = (await readdir(dir, { withFileTypes: true })).map((entry) => entry.name)
	} catch (error) {
		if (isMissing(error)) return []
		throw new Error(`cannot read config directory ${dir}: ${reasonOf(error)}`)
	}
	files.sort((left, right) => left.localeCompare(right))
	const configs: RunConfig[] = []
	for (const name of files) {
		const file = path.join(dir, name)
		const stats = await stat(file).catch((error: unknown) => {
			throw new Error(`cannot read config ${file}: ${reasonOf(error)}`)
		})
		if (!stats.isFile()) throw new Error(`invalid config entry ${file}: not a regular file`)
		if (!name.endsWith('.json')) {
			throw new Error(`invalid config file name ${file}: file name must be "<id>.json"`)
		}
		const id = name.slice(0, -'.json'.length)
		const checked = validateConfigId(id)
		if (checked.id === undefined) throw new Error(`invalid config file name ${file}: ${checked.error}`)
		let raw: string
		try {
			raw = await readFile(file, 'utf8')
		} catch (error) {
			throw new Error(`cannot read config ${file}: ${reasonOf(error)}`)
		}
		configs.push(parseConfigText(file, raw, id, workspace))
	}
	return configs
}

/** The form a config takes on disk: the file name is the id and the directory is the workspace. */
function storedForm(config: RunConfig): RunConfigFile {
	const stored: Record<string, unknown> = { ...config }
	delete stored['id']
	delete stored['workspace']
	return stored as unknown as RunConfigFile
}

async function writeConfigFile(workspace: string, config: RunConfig): Promise<void> {
	const file = configFile(workspace, config.id)
	await mkdir(runsDir(workspace), { recursive: true })
	await writeFile(file, `${JSON.stringify(storedForm(config), null, '\t')}\n`, 'utf8')
}

async function pathExists(file: string): Promise<boolean> {
	try {
		await stat(file)
		return true
	} catch (error) {
		if (isMissing(error)) return false
		throw error
	}
}

/** Insert or replace one configuration's own file. */
export async function saveConfig(workspace: string, config: RunConfig): Promise<void> {
	const checked = validateConfigId(config.id)
	if (checked.id === undefined) {
		throw new Error(`invalid config file name ${configFile(workspace, config.id)}: ${checked.error}`)
	}
	await writeConfigFile(workspace, { ...config, id: checked.id })
}

/**
 * Move one configuration to a new file name and write its new contents.
 * Refuses to consume a file another config already owns.
 */
export async function renameConfig(workspace: string, previousId: string, config: RunConfig): Promise<void> {
	const previous = validateConfigId(previousId)
	if (previous.id === undefined) {
		throw new Error(`invalid config file name ${configFile(workspace, previousId)}: ${previous.error}`)
	}
	const next = validateConfigId(config.id)
	if (next.id === undefined) {
		throw new Error(`invalid config file name ${configFile(workspace, config.id)}: ${next.error}`)
	}
	if (previous.id === next.id) {
		await writeConfigFile(workspace, { ...config, id: next.id })
		return
	}
	const source = configFile(workspace, previous.id)
	const destination = configFile(workspace, next.id)
	if (await pathExists(destination)) {
		throw new Error(`config id "${next.id}" already exists at ${destination}`)
	}
	if (!(await pathExists(source))) {
		throw new Error(`no config with id "${previous.id}" at ${source}`)
	}
	await rename(source, destination)
	await writeConfigFile(workspace, { ...config, id: next.id })
}

/** Remove one configuration's file; false when it was already absent. */
export async function deleteConfig(workspace: string, id: string): Promise<boolean> {
	const checked = validateConfigId(id)
	if (checked.id === undefined) {
		throw new Error(`invalid config file name ${configFile(workspace, id)}: ${checked.error}`)
	}
	try {
		await unlink(configFile(workspace, checked.id))
		return true
	} catch (error) {
		if (isMissing(error)) return false
		throw new Error(`cannot delete config ${configFile(workspace, checked.id)}: ${reasonOf(error)}`)
	}
}
