/**
 * The config files themselves: one file per id, fail-loud reads with the file
 * path, and a tool that starts a good config while a sibling file is broken.
 */

import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { configFile, discoverStores, readConfig, readConfigs, runsDir } from '../src/run-store.ts'
import { findConfig, storeConfig, forgetConfig } from '../src/run-service.ts'
import { validateConfigId } from '../src/runs.ts'
import { registerRunTools } from '../src/run-tools.ts'

test('configurations are one file per id named by the file stem', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-run-files-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const workspace = path.join(root, 'project')
	await mkdir(workspace, { recursive: true })

	const saved = await storeConfig(workspace, { id: 'client', description: 'Fabric', task: ':fabric:runClient' })
	assert.equal(saved.id, 'client')
	assert.equal(saved.workspace, workspace)
	const file = path.join(runsDir(workspace), 'client.json')
	const disk = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
	assert.equal(disk['id'], undefined)
	assert.equal(disk['workspace'], undefined)
	assert.equal(disk['task'], ':fabric:runClient')
	await assert.rejects(readFile(path.join(workspace, '.dsh', 'minecraft-dev', 'runs.json')))

	await storeConfig(workspace, { id: 'server', task: ':runServer' })
	assert.deepEqual(
		(await readConfigs(workspace)).map((config) => config.id),
		['client', 'server'],
	)
	assert.equal((await readConfig(workspace, 'client'))?.description, 'Fabric')

	await storeConfig(workspace, { id: 'client', description: 'updated', task: ':fabric:runClient' })
	assert.equal((await readConfig(workspace, 'client'))?.description, 'updated')
	assert.equal(await forgetConfig(workspace, 'server'), true)
	await assert.rejects(readFile(configFile(workspace, 'server')))
	assert.equal(await forgetConfig(workspace, 'server'), false)

	// Renaming through the store moves the file and leaves the id as its name.
	await storeConfig(workspace, { id: 'client-renamed', task: ':fabric:runClient' }, 'client')
	assert.equal(await readConfig(workspace, 'client'), undefined)
	assert.equal((await readConfig(workspace, 'client-renamed'))?.id, 'client-renamed')
	await assert.rejects(readFile(configFile(workspace, 'client')))

	// A rename onto an existing id refuses to consume the other config's file.
	await storeConfig(workspace, { id: 'other', task: ':other:runClient' })
	await assert.rejects(
		storeConfig(workspace, { id: 'other', task: ':x:runClient' }, 'client-renamed'),
		/already exists/,
	)
	assert.equal((await readConfig(workspace, 'client-renamed'))?.id, 'client-renamed')
	assert.equal((await readConfig(workspace, 'other'))?.id, 'other')

	// The old single-file store is not read for compatibility.
	await writeFile(
		path.join(workspace, '.dsh', 'minecraft-dev', 'runs.json'),
		JSON.stringify({ configs: [{ id: 'legacy', task: ':run' }] }),
		'utf8',
	)
	assert.deepEqual(
		(await readConfigs(workspace)).map((config) => config.id),
		['client-renamed', 'other'],
	)
	assert.equal(await findConfig(workspace, 'legacy'), undefined)
})

test('invalid config files and names fail loudly with the file path', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-run-invalid-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const workspace = path.join(root, 'project')
	const dir = runsDir(workspace)
	await mkdir(dir, { recursive: true })
	const broken = path.join(dir, 'broken.json')
	await writeFile(path.join(dir, 'good.json'), JSON.stringify({ task: ':runClient' }), 'utf8')
	await writeFile(broken, '{', 'utf8')

	await assert.rejects(readConfigs(workspace), (error: Error) => {
		assert.match(error.message, /broken\.json/)
		assert.match(error.message, /not valid JSON/)
		return true
	})
	// Reading one config by its stem ignores a broken sibling.
	assert.equal((await findConfig(workspace, 'good'))?.id, 'good')
	await assert.rejects(findConfig(workspace, 'broken'), (error: Error) => {
		assert.match(error.message, /broken\.json/)
		assert.match(error.message, /not valid JSON/)
		return true
	})

	await rm(broken)
	const missing = path.join(dir, 'missing.json')
	await writeFile(missing, '{}', 'utf8')
	await assert.rejects(readConfigs(workspace), (error: Error) => {
		assert.match(error.message, /missing\.json/)
		assert.match(error.message, /either task or command is required/)
		return true
	})

	await rm(missing)
	const invalidValue = path.join(dir, 'invalid-value.json')
	await writeFile(invalidValue, JSON.stringify({ task: ':run', args: 'x' }), 'utf8')
	await assert.rejects(readConfigs(workspace), (error: Error) => {
		assert.match(error.message, /invalid-value\.json/)
		assert.match(error.message, /args must be an array of strings/)
		return true
	})

	await rm(invalidValue)
	const ownFields = path.join(dir, 'own-fields.json')
	await writeFile(ownFields, JSON.stringify({ id: 'x', task: ':run' }), 'utf8')
	await assert.rejects(readConfigs(workspace), (error: Error) => {
		assert.match(error.message, /own-fields\.json/)
		assert.match(error.message, /id belongs to the file name/)
		return true
	})

	await rm(ownFields)
	const badName = path.join(dir, 'bad name.json')
	await writeFile(badName, JSON.stringify({ task: ':runClient' }), 'utf8')
	await assert.rejects(readConfigs(workspace), (error: Error) => {
		assert.match(error.message, /bad name\.json/)
		assert.match(error.message, /invalid config file name/)
		return true
	})

	await rm(badName)
	const wrongExtension = path.join(dir, 'notes.txt')
	await writeFile(wrongExtension, JSON.stringify({ task: ':run' }), 'utf8')
	await assert.rejects(readConfigs(workspace), (error: Error) => {
		assert.match(error.message, /notes\.txt/)
		assert.match(error.message, /file name must be "<id>\.json"/)
		return true
	})

	// An id that would leave the runs directory is refused before any file access.
	await assert.rejects(readConfig(workspace, '../escape'), (error: Error) => {
		assert.match(error.message, /invalid config file name/)
		assert.match(error.message, /config id may only contain/)
		return true
	})
})

test('config ids are cross-platform file name stems', () => {
	assert.equal(validateConfigId('client-1.2_final').id, 'client-1.2_final')
	for (const bad of ['', 'bad id', 'a/b', 'a\\b', '.hidden', 'trailing.', '.', '..', 'con', 'NUL', 'COM1', 'lpt9']) {
		assert.ok(validateConfigId(bad).error !== undefined, `rejects ${JSON.stringify(bad)}`)
	}
	assert.equal(validateConfigId(1).error !== undefined, true)
})

test('a broken store is an error in discovery, not an empty store', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-run-discovery-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	const workspace = path.join(root, 'project')
	const dir = runsDir(workspace)
	await mkdir(dir, { recursive: true })
	await writeFile(path.join(dir, 'broken.json'), '{', 'utf8')
	await assert.rejects(
		discoverStores(workspace, async () => []),
		(error: Error) => {
			assert.match(error.message, /broken\.json/)
			assert.match(error.message, /not valid JSON/)
			return true
		},
	)
})

async function writeExitWrapper(workspace: string): Promise<void> {
	if (process.platform === 'win32') {
		await writeFile(path.join(workspace, 'gradlew.bat'), '@echo off\r\necho wrapper %*\r\nexit /b 0\r\n', 'utf8')
		return
	}
	const file = path.join(workspace, 'gradlew')
	await writeFile(file, '#!/bin/sh\necho wrapper "$@"\nexit 0\n', 'utf8')
	await chmod(file, 0o755)
}

test('mc_run starts a config by file stem even when a sibling file is invalid', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-run-tool-'))
	const previousHome = process.env['DSH_HOME']
	process.env['DSH_HOME'] = path.join(root, 'home')
	context.after(async () => {
		if (previousHome === undefined) delete process.env['DSH_HOME']
		else process.env['DSH_HOME'] = previousHome
		await rm(root, { recursive: true, force: true })
	})
	const workspace = path.join(root, 'project')
	await mkdir(workspace, { recursive: true })
	await writeExitWrapper(workspace)
	await writeFile(path.join(workspace, 'sleepy.cjs'), 'setTimeout(() => {}, 30000)\n', 'utf8')
	const dir = runsDir(workspace)
	await mkdir(dir, { recursive: true })
	await writeFile(
		path.join(dir, 'good.json'),
		JSON.stringify({ task: ':client:runClient', windowTitle: false }),
		'utf8',
	)
	await writeFile(
		path.join(dir, 'raw.json'),
		JSON.stringify({ command: 'node sleepy.cjs', debug: true, windowTitle: false }),
		'utf8',
	)
	await writeFile(path.join(dir, 'broken.json'), '{', 'utf8')

	const tools: ToolDefinition[] = []
	registerRunTools(
		{ tools: { register: (definition: ToolDefinition) => tools.push(definition) } } as never,
		undefined,
		() => true,
	)
	const runTool = tools.find((definition) => definition.name === 'mc_run')
	assert.ok(runTool)

	const schema = projectToolSchema(runTool, true)
	const properties = ((schema.parameters as { properties?: Record<string, unknown> }).properties ?? {}) as Record<
		string,
		{ enum?: string[] }
	>
	assert.equal('config' in properties, false)
	assert.deepEqual(properties['action']?.enum, [
		'start',
		'stop',
		'status',
		'logs',
		'shot',
		'cmd',
		'exec',
		'resize',
		'watch',
	])

	const started = (await runTool.execute({ action: 'start', workspace, id: 'good' }, {
		signal: AbortSignal.timeout(30_000),
	} as never)) as { run?: { config_id?: string } }
	assert.equal(started.run?.config_id, 'good')
	await runTool.execute({ action: 'stop', workspace, id: 'good' }, { signal: AbortSignal.timeout(10_000) } as never)

	// A raw command is not a Gradle JavaExec, so `debug` must not record or
	// reserve a JDWP port that nothing was ever injected with.
	const raw = (await runTool.execute({ action: 'start', workspace, id: 'raw' }, {
		signal: AbortSignal.timeout(30_000),
	} as never)) as { run?: { jdwp_port?: number; run_id?: string; alive?: boolean } }
	assert.equal(raw.run?.jdwp_port, undefined)
	await runTool.execute({ action: 'stop', workspace, id: 'raw' }, { signal: AbortSignal.timeout(10_000) } as never)

	for (const action of ['list', 'save', 'delete']) {
		await assert.rejects(
			runTool.execute({ action, workspace }, { signal: AbortSignal.timeout(5_000) } as never),
			/unsupported action|invalid|action/,
		)
	}
})
