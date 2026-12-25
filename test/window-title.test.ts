import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { initScriptFor, validateConfigFile } from '../src/runs.ts'
import { composeWindowTitle, resolveWindowTitle, windowTitleCustom, windowTitleEnabled } from '../src/window-title.ts'

test('window titles carry an optional custom name, branch and config id', () => {
	assert.equal(composeWindowTitle({ branch: 'feat/ui', configId: 'client', custom: 'zszm' }), '[zszm] feat/ui client')
	assert.equal(composeWindowTitle({ branch: 'main', configId: 'client' }), 'main client')
	assert.equal(composeWindowTitle({ configId: 'client', custom: ' Alice ' }), '[Alice] client')
	assert.equal(composeWindowTitle({ branch: 'feat/ui', configId: 'client', custom: 'a\nb' }), '[a b] feat/ui client')
})

test('a config title comes from its own name or the joining identity', () => {
	assert.equal(windowTitleEnabled({ windowTitle: false }), false)
	assert.equal(windowTitleEnabled({ windowTitle: 'zszm' }), true)
	assert.equal(windowTitleCustom({ windowTitle: 'zszm' }, 'Alice'), 'zszm')
	assert.equal(windowTitleCustom({ windowTitle: true }, 'Alice'), 'Alice')
	assert.equal(windowTitleCustom({ windowTitle: '  ' }, 'Alice'), 'Alice')
	assert.equal(windowTitleCustom({}, undefined), undefined)
})

test('windowTitle validation accepts false, true and a string', () => {
	for (const value of [false, true, 'zszm', '']) {
		const result = validateConfigFile({ task: ':client:runClient', windowTitle: value })
		assert.equal(result.error, undefined, `windowTitle ${JSON.stringify(value)} should be accepted`)
	}
	const string = validateConfigFile({ task: ':client:runClient', windowTitle: '  zszm  ' })
	assert.equal(string.config?.windowTitle, 'zszm')
	const off = validateConfigFile({ task: ':client:runClient', windowTitle: false })
	assert.equal(off.config?.windowTitle, false)
	assert.match(validateConfigFile({ task: ':client:runClient', windowTitle: 7 }).error ?? '', /windowTitle/)
})

test('an init script can carry the per-run title marker', () => {
	const script = initScriptFor(
		{ id: 'client', workspace: '/w', task: ':client:runClient', kind: 'client' },
		{ jvmArgs: ['-Ddsh.windowTitleId=client-123-abc'] },
	)
	assert.ok(script)
	assert.match(script, /jvmArgs '-Ddsh\.windowTitleId=client-123-abc'/)
})

test('resolving a title skips disabled and isolated clients', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-title-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const client = { id: 'client', windowTitle: true as const }
	assert.equal(await resolveWindowTitle(root, { ...client, windowTitle: false }, 'Alice'), undefined)
	assert.equal(await resolveWindowTitle(root, { ...client, isolatedDesktop: true }, 'Alice'), undefined)
	assert.equal(await resolveWindowTitle(root, client, 'Alice'), '[Alice] client')
	assert.equal(await resolveWindowTitle(root, { id: 'client' }, undefined), 'client')
})

test('the configuration route carries windowTitle to the editor and back', async (context) => {
	const { handleRunRequest } = await import('../src/run-routes.ts')
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-title-route-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const post = async (body: unknown) => {
		const response = await handleRunRequest(
			new Request('http://127.0.0.1/api/minecraft-dev/runs', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body),
			}),
			{ workspaceOfSession: async () => undefined },
		)
		return (await response.json()) as {
			ok: boolean
			error?: string
			value?: { configs?: Array<Record<string, unknown>> }
		}
	}
	const saved = await post({
		action: 'save',
		workspace: root,
		config: { id: 'client', task: ':runClient', windowTitle: 'zszm' },
	})
	assert.equal(saved.ok, true, saved.error)
	assert.equal(saved.value?.configs?.[0]?.['windowTitle'], 'zszm')
	const off = await post({
		action: 'save',
		workspace: root,
		config: { id: 'client', task: ':runClient', windowTitle: false },
	})
	assert.equal(off.ok, true, off.error)
	assert.equal(off.value?.configs?.[0]?.['windowTitle'], false)
})
