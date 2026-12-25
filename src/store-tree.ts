/**
 * The picker's tree: where this workspace's run configurations live.
 *
 * A checkout that keeps its branches as sibling worktrees (`main/`, `feat/`) is
 * the ordinary case: the Session's directory is the repository top and the
 * configs are one level down. git answers with the checkouts, which may sit
 * outside the workspace or on another drive, so a row's label is its path
 * relative to the workspace when it is inside, and the directory's own name
 * with its parent as the muted detail when it is not.
 *
 * Pure: no filesystem, no React, so the shape is testable on its own.
 */

/** One store the Host reported, mirroring `RunStore` without importing its module. */
export interface StoreEntry {
	/** absolute directory holding `.dsh/minecraft-dev/runs/` */
	workspace: string
	title: string
	count: number
	/** path relative to the Session's directory, or the absolute path when it sits outside */
	relative: string
	/** path inside the DSH Workspace group, when the Host supplies one */
	groupRelative?: string
	/** the checkout directory was deleted; only live runs remain */
	removed?: boolean
}

/** One row of the tree, already ordered and indented. */
export interface StoreTreeRow {
	/** stable identity for React and for tests */
	key: string
	/** the row's own text, the last path segment */
	label: string
	/** muted suffix: the full path of the root, or the parent of an outside checkout */
	detail: string
	/** the store this row opens; null for a grouping row */
	workspace: string | null
	/** configs in this row's subtree */
	count: number
	depth: number
	/** a row that holds other rows, so it gets a disclosure mark */
	hasChildren: boolean
	/** the row's checkout directory is gone */
	removed?: boolean
}

const SEPARATORS = /[\\/]+/

/** The last segment of a path written with either separator. */
function basename(dir: string): string {
	const parts = dir.split(SEPARATORS).filter((part) => part !== '')
	return parts[parts.length - 1] ?? dir
}

/** Everything before the last segment. */
function dirname(dir: string): string {
	const index = Math.max(dir.lastIndexOf('/'), dir.lastIndexOf('\\'))
	return index <= 0 ? dir : dir.slice(0, index)
}

/** A relative path is inside the workspace; a drive letter or a leading slash is not. */
function isAbsolute(label: string): boolean {
	return /^([a-zA-Z]:[\\/]|[\\/])/.test(label)
}

/** Mutable node used while the tree is assembled. */
interface Node {
	key: string
	label: string
	detail: string
	workspace: string | null
	count: number
	removed?: boolean
	children: Map<string, Node>
}

function node(key: string, label: string, detail = ''): Node {
	return { key, label, detail, workspace: null, count: 0, children: new Map() }
}

/**
 * Rows to render, root first, depth-first.
 *
 * Without a Workspace group the Session's directory is the root and an empty
 * root with only one nested store folds into that store's row. With a group
 * root (the DSH Workspace), the root row stays as the group even when it holds
 * no configs itself; all worktrees inside its path nest below it, while a
 * checkout outside it is filed under its own top-level grouping row instead of
 * a chain of drive and directory rows.
 * @param stores - what the Host reported.
 * @param outsideLabel - the grouping row's text, translated by the caller.
 * @param rootTitle - the DSH Workspace group's title; absent for the legacy tree root.
 * @returns ordered rows with their depth.
 */
export function storeTree(stores: readonly StoreEntry[], outsideLabel: string, rootTitle?: string): StoreTreeRow[] {
	const grouped = rootTitle !== undefined
	const relativeOf = (store: StoreEntry): string => (grouped ? (store.groupRelative ?? store.relative) : store.relative)
	const root = stores.find((row) => relativeOf(row) === '') ?? null
	if (!grouped && root === null) return []
	// The workspace's own name identifies the legacy root; a DSH group uses its
	// registered title, which may be a Project name rather than a folder name.
	const top = node(
		'root',
		rootTitle !== undefined && rootTitle.trim() !== '' ? rootTitle : basename(root?.workspace ?? ''),
	)
	if (root !== null) {
		top.workspace = root.workspace
		top.count = root.count
		if (root.removed === true) top.removed = true
	}
	let outside = node('outside', outsideLabel)

	for (const store of stores) {
		if (store === root) continue
		const relative = relativeOf(store)
		if (isAbsolute(relative)) {
			// Its place on disk says nothing a reader can use here, so the row keeps
			// its own name and shows where it is as the detail.
			const row = node(`out:${store.workspace}`, basename(store.workspace), dirname(store.workspace))
			row.workspace = store.workspace
			row.count = store.count
			if (store.removed === true) row.removed = true
			outside.children.set(row.key, row)
			continue
		}
		let parent = top
		for (const segment of relative.split('/').filter((part) => part !== '')) {
			const key = `${parent.key}/${segment}`
			let child = parent.children.get(key)
			if (child === undefined) {
				child = node(key, segment)
				parent.children.set(key, child)
			}
			parent = child
		}
		parent.workspace = store.workspace
		parent.count = store.count
		if (store.removed === true) parent.removed = true
	}

	// In the legacy tree the outside group sits below the Session directory. A
	// DSH Workspace root owns only paths inside it, so outside stores stay a
	// sibling group at the top level.
	if (outside.children.size > 0 && !grouped) top.children.set(outside.key, outside)
	const inside = flatten(compact(top, grouped))
	return grouped && outside.children.size > 0 ? [...inside, ...flatten(outside)] : inside
}

/**
 * Fold a chain of path segments into one row when there is nothing to choose
 * between them, and fold an empty legacy root into its only nested store. An
 * explicit DSH Workspace group stays even when it has one child.
 */
function compact(node: Node, keepRoot = false): Node {
	for (const [key, child] of [...node.children]) node.children.set(key, compact(child))
	if (node.key !== 'outside' && node.key !== 'root' && node.workspace === null && node.children.size === 1) {
		const child = [...node.children.values()][0]
		return {
			...child,
			key: node.key,
			label: `${node.label}/${child.label}`,
		}
	}
	if (!keepRoot && node.key === 'root' && node.count === 0 && node.children.size === 1) {
		const child = [...node.children.values()][0]
		if (child.key !== 'outside' && child.workspace !== null) {
			return {
				...child,
				key: node.key,
				label: `${node.label}/${child.label}`,
			}
		}
	}
	return node
}

/** Configs in this node and everything below it. */
function subtreeCount(node: Node): number {
	let sum = node.count
	for (const child of node.children.values()) sum += subtreeCount(child)
	return sum
}

/** Rows left after the contents of collapsed path groups are removed. */
export function visibleStoreTreeRows(rows: readonly StoreTreeRow[], collapsed: ReadonlySet<string>): StoreTreeRow[] {
	const visible: StoreTreeRow[] = []
	let hiddenBelow: number | null = null
	for (const row of rows) {
		if (hiddenBelow !== null) {
			if (row.depth > hiddenBelow) continue
			hiddenBelow = null
		}
		visible.push(row)
		if (row.workspace === null && row.hasChildren && collapsed.has(row.key)) hiddenBelow = row.depth
	}
	return visible
}

/** Depth-first rows; a grouping row carries the total of what it holds. */
function flatten(node: Node, depth = 0): StoreTreeRow[] {
	const children = [...node.children.values()].sort((a, b) => a.label.localeCompare(b.label))
	const rows: StoreTreeRow[] = [
		{
			key: node.key,
			label: node.label,
			detail: node.detail,
			workspace: node.workspace,
			count: node.workspace === null ? subtreeCount(node) : node.count,
			depth,
			hasChildren: node.children.size > 0,
			...(node.removed === true ? { removed: true } : {}),
		},
	]
	for (const child of children) rows.push(...flatten(child, depth + 1))
	return rows
}
