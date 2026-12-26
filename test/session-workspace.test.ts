import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { registerRunTools } from '../src/run-tools.ts'

test('mc_run follows the calling session working directory on every call', async () => {
	let tool: ToolDefinition | undefined
	const workingDirectory = { get: (session: { cwd: string }) => session.cwd }
	registerRunTools(
		{
			tools: {
				register: (definition: ToolDefinition) => {
					tool = definition
					return () => {}
				},
			},
			get: (name: string) => (name === 'workingDirectory' ? workingDirectory : undefined),
		} as never,
		undefined,
		() => true,
	)
	assert.ok(tool)

	const session = { cwd: path.join(os.tmpdir(), 'mcd-session-workspace-a') }
	const first = (await tool.execute({ action: 'status' }, {
		signal: AbortSignal.timeout(5_000),
		agent: { id: 'session-a', session },
	} as never)) as { workspace?: string }
	assert.equal(first.workspace, session.cwd)

	session.cwd = path.join(os.tmpdir(), 'mcd-session-workspace-b')
	const second = (await tool.execute({ action: 'status' }, {
		signal: AbortSignal.timeout(5_000),
		agent: { id: 'session-a', session },
	} as never)) as { workspace?: string }
	assert.equal(second.workspace, session.cwd)
})
