/**
 * Where the other checkouts of this project are.
 *
 * `git worktree list` is the authority on that: a worktree may sit beside the
 * workspace, outside it, or on another drive, and the answer is the same list
 * git itself would use. Layouts that name their worktrees by convention
 * (`main/`, `feat/`) only happen to line up with a directory walk.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { timeout?: number; windowsHide?: boolean; maxBuffer?: number },
) => Promise<{ stdout: string; stderr: string }>

const GIT_BIN = process.platform === 'win32' ? 'git.exe' : 'git'
const GIT_TIMEOUT_MS = 5_000

/** One checkout in `git worktree list --porcelain` output; the bare entry is not one. */
export function parseWorktreeList(text: string): string[] {
	const paths: string[] = []
	let bare = false
	for (const line of text.split('\n')) {
		if (line.startsWith('worktree ')) {
			bare = false
			paths.push(line.slice('worktree '.length).trim())
		} else if (line.trim() === 'bare') {
			bare = true
			if (paths.length > 0) paths.pop()
		}
	}
	return paths.filter((entry) => entry !== '')
}

/**
 * Every worktree of the repository the workspace belongs to.
 *
 * A layout whose top directory is not itself a checkout (a `.bare` beside the
 * worktrees) still answers, because git resolves the environment upward from
 * the path it is given. No git, no repository, or a timeout yields an empty
 * list rather than an error: discovery then falls back to a directory walk.
 * @param workspace - absolute directory to ask from.
 * @returns absolute worktree directories, excluding the bare entry.
 */
export async function worktreePaths(workspace: string): Promise<string[]> {
	try {
		const { stdout } = await execFileAsync(GIT_BIN, ['-C', workspace, 'worktree', 'list', '--porcelain'], {
			timeout: GIT_TIMEOUT_MS,
			windowsHide: true,
			maxBuffer: 1 << 20,
		})
		return parseWorktreeList(stdout)
	} catch {
		return []
	}
}
