import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { chooseShotChannel } from '../src/capture.ts'
import { describedString, gameShotSnippet, isCompletePng, waitForGameShot } from '../src/game-shot.ts'
import { attachShotImage, prepareShotImage } from '../src/shot-image.ts'
import { registerRunTools } from '../src/run-tools.ts'

const ONE_PIXEL_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
	'base64',
)

test('auto uses the game channel for client runs and non-Windows, else the window', () => {
	assert.equal(chooseShotChannel('auto', 'win32', true), 'game')
	assert.equal(chooseShotChannel('auto', 'win32', false), 'window')
	// No window backend exists outside Windows, so auto must use the game.
	assert.equal(chooseShotChannel('auto', 'linux', false), 'game')
	assert.equal(chooseShotChannel('auto', 'darwin', true), 'game')
	// Explicit requests win everywhere; availability is reported when execute runs.
	assert.equal(chooseShotChannel('window', 'linux', true), 'window')
	assert.equal(chooseShotChannel('print-window', 'win32', true), 'print-window')
	assert.equal(chooseShotChannel('screen', 'win32', true), 'screen')
	assert.equal(chooseShotChannel('game', 'win32', false), 'game')
})

test('the in-game snippet invokes Screenshot.grab without hard-coding one render-target type', () => {
	const snippet = gameShotSnippet('dsh-shot-123-abcd')
	assert.match(snippet, /net\.minecraft\.client\.Screenshot/)
	assert.match(snippet, /method\.getName\(\)\.equals\("grab"\)/)
	// 1.20–1.21.10 take a 4-arg grab; 1.21.11+ and 26.x add the downscale int.
	assert.match(snippet, /types\.length != 4 && types\.length != 5/)
	assert.match(snippet, /grab\.getParameterCount\(\) == 5/)
	// The render target and game directory are discovered by their stable
	// meanings rather than one version's method/field signature.
	assert.match(snippet, /getMainRenderTarget/)
	assert.match(snippet, /gameRenderer/)
	assert.match(snippet, /mainRenderTarget/)
	assert.match(snippet, /gameDirectory/)
	assert.match(snippet, /"dsh-shot-123-abcd"/)
	// The snippet never imports a game class at host build time.
	assert.doesNotMatch(snippet, /^import\s+net\.minecraft/m)
	assert.throws(() => gameShotSnippet('bad"name'), /invalid screenshot name/)
})

test('the agent string envelope yields the screenshots directory', () => {
	assert.equal(describedString('java.lang.String: C:\\run\\screenshots'), 'C:\\run\\screenshots')
	assert.equal(describedString('java.lang.Integer: 3'), undefined)
})

test('waitForGameShot accepts an extensionless or .png complete screenshot and rejects partial writes', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-shot-wait-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const name = 'dsh-shot-1-abcd'
	await writeFile(path.join(root, 'unrelated.png'), ONE_PIXEL_PNG)
	// Truncated: the write has started but IEND is not there yet.
	await writeFile(path.join(root, name), ONE_PIXEL_PNG.subarray(0, 20))
	assert.equal(isCompletePng(ONE_PIXEL_PNG), true)
	assert.equal(isCompletePng(ONE_PIXEL_PNG.subarray(0, 20)), false)
	await assert.rejects(waitForGameShot(root, name, 120), /no complete screenshot/)

	const writing = waitForGameShot(root, name, 5_000)
	await new Promise((resolve) => setTimeout(resolve, 120))
	await writeFile(path.join(root, name), ONE_PIXEL_PNG)
	assert.equal(await writing, path.join(root, name))

	// A version that appends .png is found the same way.
	const withExtension = 'dsh-shot-2-abcd'
	await writeFile(path.join(root, `${withExtension}.png`), ONE_PIXEL_PNG)
	assert.equal(await waitForGameShot(root, withExtension, 1_000), path.join(root, `${withExtension}.png`))
})

test('prepareShotImage gates the capture on an image-capable route and a mounted store', async () => {
	const signal = new AbortController().signal
	const attachments = { saveImage: async () => ({}) }
	const llm = { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) }
	const host = (services: Record<string, unknown>) => ({ get: (name: string) => services[name] })
	const ok = await prepareShotImage(host({ attachments, llm }), {
		signal,
		agent: { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } },
	})
	assert.equal(ok.attachments, attachments)

	await assert.rejects(
		prepareShotImage(
			host({
				attachments,
				llm: { resolveModelInfo: async () => ({ inputModalities: ['text'] }) },
			}),
			{ signal, agent: { options: { provider: 'p', model: 'm' } } },
		),
		/does not declare image input/,
	)
	await assert.rejects(
		prepareShotImage(host({ llm }), { signal, agent: { options: { provider: 'p', model: 'm' } } }),
		/no attachment service is mounted/,
	)
	await assert.rejects(
		prepareShotImage(host({ attachments }), { signal, agent: {} }),
		/model route could not be resolved/,
	)
})

test('attachShotImage commits the PNG as a durable attachment and reports its facts', async () => {
	const saved: unknown[] = []
	const delivery = {
		attachments: {
			saveImage: async (input: unknown) => {
				saved.push(input)
				return {
					attachmentId: 'att-1',
					mediaType: 'image/png' as const,
					bytes: 68,
					width: 1,
					height: 1,
					originalDimensions: { width: 3840, height: 2160 },
				}
			},
		},
	}
	const value = await attachShotImage(delivery, ONE_PIXEL_PNG, '/tmp/out/shot.png')
	assert.deepEqual(saved, [{ data: ONE_PIXEL_PNG, mediaType: 'image/png', name: 'shot.png' }])
	assert.deepEqual(value, {
		attachment_id: 'att-1',
		media_type: 'image/png',
		bytes: 68,
		width: 1,
		height: 1,
		original_width: 3840,
		original_height: 2160,
	})

	const failing = {
		attachments: {
			saveImage: async () => {
				throw new Error('too large')
			},
		},
	}
	await assert.rejects(attachShotImage(failing, ONE_PIXEL_PNG, '/tmp/x.png'), /cannot attach screenshot .*too large/)
})

test('mc_run renders a shot with its image block beside the path summary', () => {
	let tool: ToolDefinition | undefined
	const ctx = {
		tools: {
			register: (definition: ToolDefinition) => {
				tool = definition
				return () => {}
			},
		},
	}
	registerRunTools(ctx as never, '/workspace', () => true)
	assert.ok(tool)
	const shot = {
		path: '/tmp/out/shot.png',
		channel: 'game',
		backend: 'screenshot-grab',
		width: 1920,
		height: 1080,
		pid: 42,
		attachment: {
			attachment_id: 'att-1',
			media_type: 'image/png',
			bytes: 1234,
			width: 1920,
			height: 1080,
		},
	}
	const value = { action: 'shot', workspace: '/workspace', shot, notes: [] }
	assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value as never, ''), [])
	const blocks = tool.output.render({}, value as never)
	assert.equal(blocks.length, 2)
	const text = blocks[0] as { type: string; text?: string }
	assert.equal(text.type, 'text')
	assert.match(text.text ?? '', /shot · game · screenshot-grab · 1920x1080 · pid 42/)
	assert.match(text.text ?? '', /file: \/tmp\/out\/shot\.png/)
	const image = blocks[1] as { type: string; attachment?: Record<string, unknown> }
	assert.equal(image.type, 'image')
	assert.equal(image.attachment?.['attachmentId'], 'att-1')
	assert.equal(image.attachment?.['mediaType'], 'image/png')
	assert.equal(image.attachment?.['width'], 1920)
})
