import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { handleRunRequest } from '../src/run-routes.ts'
import { allProgramArgs, gradleArgs, initScriptFor, launchFor, validateConfigFile } from '../src/runs.ts'

test('window size validates as a client-only pair', () => {
	const set = validateConfigFile({ task: ':runClient', windowWidth: 1280, windowHeight: 720 })
	assert.equal(set.error, undefined)
	assert.equal(set.config?.windowWidth, 1280)
	assert.equal(set.config?.windowHeight, 720)

	assert.match(
		validateConfigFile({ task: ':runClient', windowWidth: 1280 }).error ?? '',
		/windowWidth and windowHeight must be set together/,
	)
	for (const [field, value] of [
		['windowWidth', 0],
		['windowWidth', 1280.5],
		['windowHeight', -1],
		['windowHeight', '720'],
	] as const) {
		const result = validateConfigFile({
			task: ':runClient',
			windowWidth: 1280,
			windowHeight: 720,
			[field]: value,
		})
		assert.match(result.error ?? '', new RegExp(field))
	}

	assert.match(
		validateConfigFile({ task: ':runServer', windowWidth: 1280, windowHeight: 720 }).error ?? '',
		/only to client/,
	)
	assert.match(
		validateConfigFile({ kind: 'server', task: ':runClient', windowWidth: 1280, windowHeight: 720 }).error ?? '',
		/only to client/,
	)
	assert.match(
		validateConfigFile({
			task: ':runClient',
			windowWidth: 1280,
			windowHeight: 720,
			args: ['--width', '800'],
		}).error ?? '',
		/--width/,
	)
	assert.match(
		validateConfigFile({
			task: ':runClient',
			windowWidth: 1280,
			windowHeight: 720,
			args: ['--height=600'],
		}).error ?? '',
		/--height/,
	)
	assert.equal(validateConfigFile({ task: ':runClient', args: ['--width', '800', '--height', '600'] }).error, undefined)
})

test('window size becomes client game arguments on every launch path', () => {
	const client = {
		id: 'client',
		workspace: '/w',
		task: ':runClient',
		args: ['--x'],
		windowWidth: 1280,
		windowHeight: 720,
	}
	assert.deepEqual(allProgramArgs(client), ['--width', '1280', '--height', '720', '--x'])

	const gradle = gradleArgs({
		...client,
		quickPlay: { singleplayer: 'w', via: 'args' },
	})
	assert.equal(gradle.at(-1), '--args=--quickPlaySingleplayer=w --width 1280 --height 720 --x')

	const script = initScriptFor({ ...client, quickPlay: { singleplayer: 'w' } })
	assert.ok(script !== undefined)
	assert.match(
		script,
		/asArguments\(\) \{ return \[ '--quickPlaySingleplayer=w', '--width', '1280', '--height', '720', '--x' \] \}/,
	)

	const command = launchFor({ ...client, command: 'java -jar game.jar' }, '')
	assert.deepEqual(command.args, ['-jar', 'game.jar', '--width', '1280', '--height', '720', '--x'])

	const server = { ...client, task: ':runServer' }
	assert.deepEqual(allProgramArgs(server), ['--x'])
	assert.equal(initScriptFor(server)?.includes('--width'), false)
	assert.deepEqual(launchFor({ ...server, command: 'java -jar server.jar' }, '').args, ['-jar', 'server.jar', '--x'])
})

test('the configuration route carries window size to the editor and back', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-window-size-route-'))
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
		config: { id: 'client', task: ':runClient', windowWidth: 1280, windowHeight: 720 },
	})
	assert.equal(saved.ok, true, saved.error)
	assert.equal(saved.value?.configs?.[0]?.['windowWidth'], 1280)
	assert.equal(saved.value?.configs?.[0]?.['windowHeight'], 720)

	const incomplete = await post({
		action: 'save',
		workspace: root,
		config: { id: 'client', task: ':runClient', windowWidth: 1280 },
	})
	assert.equal(incomplete.ok, false)
	assert.match(incomplete.error ?? '', /set together/)
})
