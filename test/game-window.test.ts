import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { gameResizeSnippet } from '../src/game-window.ts'
import { registerRunTools } from '../src/run-tools.ts'

test('the live resize snippet resolves the game window setter across mappings', () => {
	const snippet = gameResizeSnippet(1280, 720)
	assert.match(snippet, /getMethod\("getWindow"\)/)
	assert.match(snippet, /new String\[\] \{"setWindowed", "setWindowedSize"\}/)
	assert.match(snippet, /method\.invoke\(window, 1280, 720\)/)
	assert.match(snippet, /"resized to 1280x720 via " \+ name/)
	assert.equal(snippet.includes('__WIDTH__'), false)
	assert.equal(snippet.includes('__HEIGHT__'), false)

	assert.throws(() => gameResizeSnippet(0, 720), /positive integers/)
	assert.throws(() => gameResizeSnippet(1280, 720.5), /positive integers/)
	assert.throws(() => gameResizeSnippet(2_147_483_648, 720), /positive integers/)
})

test('the resize action validates dimensions before targeting a game', async () => {
	let tool: ToolDefinition | undefined
	registerRunTools(
		{
			tools: {
				register: (definition: ToolDefinition) => {
					tool = definition
					return () => {}
				},
			},
			get: () => undefined,
		} as never,
		undefined,
		() => true,
	)
	assert.ok(tool)
	const context = { signal: AbortSignal.timeout(5_000) } as never
	await assert.rejects(
		tool.execute({ action: 'resize', workspace: '/workspace', width: 0, height: 720 }, context),
		/positive integer/,
	)
	await assert.rejects(
		tool.execute({ action: 'resize', workspace: '/workspace', width: 1280, height: 720.5 }, context),
		/must be an integer/,
	)
})
