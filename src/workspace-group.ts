/**
 * The DSH Workspace whose tree contains a Session.
 *
 * DSH's workspace-tree view nests registered Workspaces by path: a Worktree
 * checkout registered below `zszm` belongs under the `zszm` group. The page
 * uses the outermost registered Workspace for its tree root, so a checkout
 * elsewhere in that tree is not mistaken for an unrelated store.
 *
 * Pure: no filesystem, no React, so the containment rules are testable.
 */

/** One Workspace record as the grouping rule sees it. */
export interface WorkspaceGroupMember {
	/** absolute, canonical directory of the Workspace */
	readonly path: string
	/** display title; the directory name is used when absent */
	readonly title?: string
	/** accounted Sessions; membership decides the Workspace before cwd does */
	readonly sessionIds?: readonly string[]
}

/** The topmost registered Workspace that contains a Session. */
export interface WorkspaceGroupRoot {
	readonly path: string
	readonly title: string
}

/** Drive-letter and UNC paths compare case-insensitively on Windows; POSIX paths do not. */
function pathForm(dir: string): string {
	const normalized = dir.replace(/\\/g, '/')
	const trimmed = normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized
	const windows = /^[A-Za-z]:([\\/]|$)/.test(dir) || dir.startsWith('\\\\')
	return windows ? (trimmed === '' ? '/' : trimmed).toLowerCase() : trimmed
}

/** Strict path containment; equal paths are not an ancestor relationship. */
function contains(parent: string, child: string): boolean {
	return child !== parent && child.startsWith(parent === '/' ? parent : `${parent}/`)
}

function basename(dir: string): string {
	const parts = dir.split(/[\\/]+/).filter((part) => part !== '')
	return parts[parts.length - 1] ?? dir
}

function titleOf(workspace: WorkspaceGroupMember): string {
	const title = workspace.title?.trim() ?? ''
	return title !== '' ? title : basename(workspace.path)
}

/**
 * The topmost registered Workspace of a Session.
 *
 * Membership in a Workspace's session account wins; otherwise the Workspace at
 * the Session's directory is used, then the nearest registered ancestor. That
 * Workspace is followed up through its registered ancestors so the result is
 * the top-level group, matching how DSH nests Workspaces in its tree.
 * @param workspaces - registered Workspace records in any order.
 * @param sessionId - the Session whose group is wanted.
 * @param cwd - the Session's working directory, when known.
 * @returns the outermost Workspace, or undefined when none accounts for it.
 */
export function workspaceGroupRoot(
	workspaces: readonly WorkspaceGroupMember[],
	sessionId: string,
	cwd?: string,
): WorkspaceGroupRoot | undefined {
	const rows = workspaces.filter((row) => row.path.trim() !== '')
	if (rows.length === 0) return undefined
	const wanted = sessionId.trim()
	const bySession =
		wanted === '' ? undefined : rows.find((row) => Array.isArray(row.sessionIds) && row.sessionIds.includes(wanted))
	const cwdForm = cwd === undefined || cwd.trim() === '' ? undefined : pathForm(cwd)
	const byDirectory = cwdForm === undefined ? undefined : rows.find((row) => pathForm(row.path) === cwdForm)
	const byAncestor =
		cwdForm === undefined
			? undefined
			: rows
					.filter((row) => contains(pathForm(row.path), cwdForm))
					.sort((a, b) => pathForm(b.path).length - pathForm(a.path).length)[0]
	const current = bySession ?? byDirectory ?? byAncestor
	if (current === undefined) return undefined

	let root = current
	for (;;) {
		const parent = rows
			.filter((row) => contains(pathForm(row.path), pathForm(root.path)))
			.sort((a, b) => pathForm(b.path).length - pathForm(a.path).length)[0]
		if (parent === undefined) break
		root = parent
	}
	return { path: root.path, title: titleOf(root) }
}
