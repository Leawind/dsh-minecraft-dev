import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
	desktopLauncherSource,
	isolatedCommandLine,
	isolatedDesktopName,
	quoteWindowsArgument,
	windowsCommandLine,
} from '../src/isolated-desktop.ts'
import { handleRunRequest } from '../src/run-routes.ts'
import { gradleArgs, usesIsolatedDesktop, validateConfigFile } from '../src/runs.ts'

test('isolated desktop command lines quote arguments and wrap batch wrappers through cmd.exe', () => {
	assert.equal(quoteWindowsArgument('plain'), 'plain')
	assert.equal(quoteWindowsArgument(''), '""')
	assert.equal(quoteWindowsArgument('two words'), '"two words"')
	assert.equal(quoteWindowsArgument('say "hi"'), '"say \\"hi\\""')
	assert.equal(quoteWindowsArgument('C:\\my dir\\'), '"C:\\my dir\\\\"')
	assert.equal(
		windowsCommandLine('C:\\Program Files\\jdk\\bin\\java.exe', ['-Dx=a b', 'say "hi"', 'plain']),
		'"C:\\Program Files\\jdk\\bin\\java.exe" "-Dx=a b" "say \\"hi\\"" plain',
	)

	const batch = isolatedCommandLine({ file: 'C:\\w\\gradlew.bat', args: [':runClient'] }, 'cmd.exe')
	assert.equal(batch, 'cmd.exe /d /s /c C:\\w\\gradlew.bat :runClient')
	const spaced = isolatedCommandLine(
		{ file: 'C:\\my work\\gradlew.bat', args: [':runClient'] },
		'C:\\Windows\\System32\\cmd.exe',
	)
	assert.equal(spaced, 'C:\\Windows\\System32\\cmd.exe /d /s /c "C:\\my work\\gradlew.bat" :runClient')

	// Only batch wrappers need cmd.exe; direct executables keep their argv.
	const direct = isolatedCommandLine({ file: 'C:\\jdk\\bin\\java.exe', args: ['-version'] }, 'cmd.exe')
	assert.equal(direct, 'C:\\jdk\\bin\\java.exe -version')
})

test('the isolated launcher creates an inactive desktop and waits for its process', () => {
	const source = desktopLauncherSource()
	assert.match(source, /CreateDesktop/)
	assert.match(source, /lpDesktop = desktop/)
	assert.match(source, /STARTF_USESTDHANDLES/)
	assert.match(source, /hStdOutput = GetStdHandle\(-11\)/)
	assert.match(source, /CreateProcess\(/)
	assert.match(source, /WaitForSingleObject/)
	assert.match(source, /CloseDesktop/)
	assert.match(source, /Remove-Item -LiteralPath \$Spec/)
	assert.match(source, /exit \$code/)
	assert.equal(isolatedDesktopName('my config', 'abc'), 'dsh-mc-my_config-abc')
})

test('isolatedDesktop is stored only when enabled', () => {
	const on = validateConfigFile({ task: ':runClient', isolatedDesktop: true })
	assert.equal(on.error, undefined)
	assert.equal(on.config?.isolatedDesktop, true)
	const off = validateConfigFile({ task: ':runClient', isolatedDesktop: false })
	assert.equal(off.config?.isolatedDesktop, undefined)

	// A Gradle task must not reuse a daemon that lives on another desktop;
	// other platforms ignore the field instead of rejecting the configuration.
	assert.equal(usesIsolatedDesktop({ isolatedDesktop: true }, 'win32'), true)
	assert.equal(usesIsolatedDesktop({ isolatedDesktop: true }, 'linux'), false)
	assert.equal(usesIsolatedDesktop({ isolatedDesktop: true }, 'darwin'), false)
	const config = { id: 'client', workspace: 'C:\\w', task: ':runClient', isolatedDesktop: true }
	assert.ok(gradleArgs(config, 'win32').includes('--no-daemon'))
	assert.equal(gradleArgs(config, 'linux').includes('--no-daemon'), false)
	assert.equal(gradleArgs({ ...config, isolatedDesktop: false }, 'win32').includes('--no-daemon'), false)
})

test('the configuration route returns and stores isolatedDesktop for the editor', async (context) => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-isolated-route-'))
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
		return (await response.json()) as { ok: boolean; value?: { configs?: Array<Record<string, unknown>> } }
	}
	const saved = await post({
		action: 'save',
		workspace: root,
		config: { id: 'client', task: ':runClient', isolatedDesktop: true },
	})
	assert.equal(saved.ok, true)
	assert.equal(saved.value?.configs?.[0]?.['isolatedDesktop'], true)

	const cleared = await post({
		action: 'save',
		workspace: root,
		config: { id: 'client', task: ':runClient' },
	})
	assert.equal(cleared.ok, true)
	assert.equal(cleared.value?.configs?.[0]?.['isolatedDesktop'], false)
})
