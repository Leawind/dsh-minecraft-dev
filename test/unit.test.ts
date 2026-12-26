import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compareByNewest, detectVendor, parseJavaVersion } from '../src/banner.ts'
import { parseAnsi } from '../src/ansi.ts'
import { hasPublishedMappings, isObfuscated, javaMajorOf } from '../src/facts.ts'
import { loadSkills, parseSkillDocument, registerSkills } from '../src/skills.ts'
import { fetchJson } from '../src/http.ts'
import { standardRoots } from '../src/roots.ts'
import { cmdCommandLine, gradleArgs, initScriptFor, initScriptPathOf, launchFor } from '../src/runs.ts'
import {
	changedSince,
	classFilesUnder,
	hasEnhancedRedefinition,
	hasMixinAgent,
	isGameMainClass,
	isJbr,
	parseCommandLine,
	parseJcmdList,
	parseJdwpPort,
	parseRedefineReport,
	retryPerClass,
} from '../src/hotswap.ts'

const NEWLINE = String.fromCharCode(10)
const SKILLS_ROOT = fileURLToPath(new URL('../skills/', import.meta.url))

const ORACLE_25 = `java version "25.0.3" 2026-04-21 LTS
Java(TM) SE Runtime Environment (build 25.0.3+9-LTS-195)
Java HotSpot(TM) 64-Bit Server VM (build 25.0.3+9-LTS-195, mixed mode, sharing)`

const TEMURIN_21 = `openjdk version "21.0.13" 2025-10-21 LTS
OpenJDK Runtime Environment Temurin-21.0.13+11 (build 21.0.13+11-LTS)
OpenJDK 64-Bit Server VM Temurin-21.0.13+11 (build 21.0.13+11-LTS, mixed mode, sharing)`

const LEGACY_8 = `java version "1.8.0_333"
Java(TM) SE Runtime Environment (build 1.8.0_333-b02)
Java HotSpot(TM) Client VM (build 25.333-b02, mixed mode)`

const MAPPED_DOCUMENT = { downloads: { client: {}, client_mappings: {}, server: {} } }
const UNMAPPED_DOCUMENT = { downloads: { client: {}, server: {} } }

const OBFUSCATION_CUTOFF = '2026-03-24T16:12:34+00:00'
const BEFORE_CUTOFF = '2025-11-11T10:12:34+00:00'
const AFTER_CUTOFF = '2026-11-17T12:00:00+00:00'

test('published mappings decide the obfuscated era', () => {
	assert.equal(isObfuscated(MAPPED_DOCUMENT, BEFORE_CUTOFF, OBFUSCATION_CUTOFF), true)
	// A future version that ships mappings again counts as obfuscated.
	assert.equal(isObfuscated(MAPPED_DOCUMENT, AFTER_CUTOFF, OBFUSCATION_CUTOFF), true)
	assert.equal(hasPublishedMappings(MAPPED_DOCUMENT), true)
})

test('week-numbered snapshots from both eras are told apart', () => {
	// 25w46a (2025-11-11) publishes mappings; 26w14a (2026-04-01) does not.
	assert.equal(isObfuscated(MAPPED_DOCUMENT, BEFORE_CUTOFF, OBFUSCATION_CUTOFF), true)
	assert.equal(isObfuscated(UNMAPPED_DOCUMENT, '2026-04-01T09:00:00+00:00', OBFUSCATION_CUTOFF), false)
})

test('versions published from the unobfuscated release onward are unobfuscated', () => {
	assert.equal(isObfuscated(UNMAPPED_DOCUMENT, AFTER_CUTOFF, OBFUSCATION_CUTOFF), false)
})

test('releases older than the mappings download are still the obfuscated era', () => {
	// 1.8.9 predates client_mappings, so absence of mappings cannot mean "unobfuscated".
	assert.equal(isObfuscated({ downloads: { client: {}, server: {} } }, BEFORE_CUTOFF, OBFUSCATION_CUTOFF), true)
	assert.equal(isObfuscated({}, BEFORE_CUTOFF, OBFUSCATION_CUTOFF), true)
	assert.equal(hasPublishedMappings({}), false)
})

test('a version whose release time is unknown counts as obfuscated', () => {
	assert.equal(isObfuscated(UNMAPPED_DOCUMENT, '', OBFUSCATION_CUTOFF), true)
	assert.equal(isObfuscated(UNMAPPED_DOCUMENT, '2026-11-17T12:00:00+00:00', ''), true)
})

test('the Java requirement comes from javaVersion.majorVersion', () => {
	assert.equal(javaMajorOf({ javaVersion: { component: 'java-runtime-epsilon', majorVersion: 25 } }), 25)
	assert.equal(javaMajorOf({ javaVersion: { majorVersion: 21 } }), 21)
})

test('a missing or malformed Java requirement reports zero rather than guessing', () => {
	assert.equal(javaMajorOf({}), 0)
	assert.equal(javaMajorOf({ javaVersion: {} }), 0)
	assert.equal(javaMajorOf(null), 0)
	assert.equal(javaMajorOf({ javaVersion: { majorVersion: '25' } }), 0)
})

test('reads the version and architecture from a modern banner', () => {
	assert.deepEqual(parseJavaVersion(ORACLE_25), {
		version: '25.0.3',
		major: 25,
		bits: 64,
		vendor: 'Oracle',
	})
})

test('reads a vendor-prefixed OpenJDK banner', () => {
	assert.deepEqual(parseJavaVersion(TEMURIN_21), {
		version: '21.0.13',
		major: 21,
		bits: 64,
		vendor: 'Eclipse Temurin',
	})
})

test('reads a legacy 1.x banner as its real major version', () => {
	const parsed = parseJavaVersion(LEGACY_8)
	assert.equal(parsed?.version, '1.8.0_333')
	assert.equal(parsed?.major, 8)
})

test('reports no runtime for output that carries no version string', () => {
	assert.equal(parseJavaVersion('java: command not found'), undefined)
	assert.equal(parseJavaVersion('Error: could not open jvm.cfg'), undefined)
})

test('names the vendor when the banner states one', () => {
	assert.equal(detectVendor('OpenJDK Runtime Environment Temurin-21.0.13+11'), 'Eclipse Temurin')
	assert.equal(detectVendor('OpenJDK Runtime Environment Corretto-17.0.9.8.1'), 'Amazon Corretto')
	assert.equal(detectVendor('OpenJDK Runtime Environment Microsoft-10000000'), 'Microsoft')
	assert.equal(detectVendor('OpenJDK Runtime Environment Zulu25.30+17-CA'), 'Azul Zulu')
	assert.equal(detectVendor(ORACLE_25), 'Oracle')
	assert.equal(detectVendor('some unknown banner'), 'unknown')
})

test('sorts newer majors and patches first', () => {
	const sorted = [
		{ major: 21, version: '21.0.13' },
		{ major: 25, version: '25.0.3' },
		{ major: 25, version: '25.0.5' },
	].sort(compareByNewest)
	assert.deepEqual(
		sorted.map((runtime) => runtime.version),
		['25.0.5', '25.0.3', '21.0.13'],
	)
})

test('always considers the Gradle toolchain directory', () => {
	const roots = standardRoots()
	assert.ok(roots.includes(path.join(os.homedir(), '.gradle', 'jdks')))
	assert.ok(roots.includes(path.join(os.homedir(), '.jdks')))
})

test('a cancelled request stops before the network', async () => {
	const controller = new AbortController()
	controller.abort()
	await assert.rejects(fetchJson('https://example.invalid/data.json', { signal: controller.signal }))
})

test('a skill document separates its frontmatter from the body', () => {
	const markdown = [
		'---',
		'name: demo-skill',
		'description: "Use when demoing."',
		'---',
		'',
		'# Demo',
		'',
		'Body.',
	].join(NEWLINE)
	const parsed = parseSkillDocument(markdown)
	assert.deepEqual(parsed, {
		name: 'demo-skill',
		description: 'Use when demoing.',
		content: ['# Demo', '', 'Body.'].join(NEWLINE),
	})
})

test('an incomplete document is not a skill', () => {
	const code = (lines: string[]) => lines.join(NEWLINE)
	assert.equal(parseSkillDocument('# No frontmatter'), undefined)
	assert.equal(parseSkillDocument(code(['---', 'name: demo', '---', 'body'])), undefined)
	assert.equal(parseSkillDocument(code(['---', 'name: demo', 'description: d', '---', ''])), undefined)
	assert.equal(parseSkillDocument(code(['---', 'name: demo', 'description: d'])), undefined)
})

test('every bundled skill parses into an addressable skill', () => {
	const skills = loadSkills(SKILLS_ROOT)
	assert.ok(skills.length > 0)
	for (const skill of skills) {
		assert.match(skill.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, skill.name)
		assert.ok(skill.description.length > 0, skill.name)
		assert.ok(skill.content.length > 0, skill.name)
	}
})

test('every reference indexed by the bundled skill exists', () => {
	const skills = loadSkills(SKILLS_ROOT)
	for (const skill of skills) {
		const links = [...skill.content.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1])
		for (const link of links) {
			assert.ok(existsSync(path.resolve(skill.directory, link)), `${skill.name} links to ${link}`)
		}
	}
})

test('registration hands each bundled skill to the registry with its directory', () => {
	const seen: Array<{ name: string; source?: string; resourceBase?: { kind: string; path: string } }> = []
	const count = registerSkills({ register: (skill) => seen.push(skill) }, SKILLS_ROOT)
	assert.equal(count, seen.length)
	for (const skill of seen) {
		assert.equal(skill.resourceBase?.kind, 'directory')
		assert.ok(skill.resourceBase?.path.length)
		// The registry validates a registration again when the body is loaded, and
		// that pass rejects a missing source: registering one would succeed here and
		// fail for every reader.
		assert.equal(skill.source, 'bundled', skill.name)
	}
})

test('reads the JVMs jcmd lists', () => {
	const listing = [
		'22800 org.gradle.wrapper.GradleWrapperMain 1.21.1-fabric:runClient',
		'45720 net.fabricmc.devlaunchinjector.Main',
		'',
	].join(NEWLINE)
	const processes = parseJcmdList(listing)
	assert.deepEqual(processes, [
		{ pid: 22800, mainClass: 'org.gradle.wrapper.GradleWrapperMain' },
		{ pid: 45720, mainClass: 'net.fabricmc.devlaunchinjector.Main' },
	])
	assert.equal(isGameMainClass('net.fabricmc.devlaunchinjector.Main'), true)
	assert.equal(isGameMainClass('net.minecraft.client.main.Main'), true)
	assert.equal(isGameMainClass('net.minecraft.server.Main'), true)
	assert.equal(isGameMainClass('org.gradle.wrapper.GradleWrapperMain'), false)
})

test('reads the JDWP port from the agent argument', () => {
	const args =
		'-Dfabric.dli.env=client -agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5007 -Xmx2G'
	assert.equal(parseJdwpPort(args), 5007)
	assert.equal(parseJdwpPort('-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=*:5008'), 5008)
	assert.equal(parseJdwpPort('-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=5009'), 5009)
	assert.equal(parseJdwpPort('-Dfabric.dli.env=client -Xmx2G'), undefined)
})

test('reads jcmd VM.command_line sections', () => {
	const output = [
		'45720:',
		'VM Arguments:',
		'jvm_args: -Dfabric.dli.env=client -XX:+AllowEnhancedClassRedefinition -javaagent:C:/mixin/sponge-mixin.jar',
		'java_command: net.fabricmc.devlaunchinjector.Main',
		'java_class_path (initial): a/classes;b/deps.jar',
	].join(NEWLINE)
	const parsed = parseCommandLine(output)
	assert.equal(parsed.mainClass, 'net.fabricmc.devlaunchinjector.Main')
	assert.deepEqual(parsed.classPath, ['a/classes', 'b/deps.jar'])
	assert.equal(hasEnhancedRedefinition(parsed.jvmArgs), true)
	assert.equal(hasMixinAgent(parsed.jvmArgs), true)
	assert.equal(hasEnhancedRedefinition('-Xmx2G'), false)
	assert.equal(isJbr(['openjdk version "21.0.5" 2025-04-15', 'JetBrains Runtime'].join(NEWLINE)), true)
	assert.equal(isJbr('openjdk version "21.0.5"'), false)
})

test('parses structured redefinition outcomes', () => {
	const report = parseRedefineReport(
		[
			'{"class":"a.B","ok":true}',
			'{"class":"a.C","ok":false,"kind":"structural","error":"UnsupportedOperationException: add method not implemented"}',
			'{"class":"a.D","ok":false,"kind":"not-loaded","error":"class not loaded"}',
			'{"class":"a.E","ok":false,"kind":"unknown","error":"something unexpected"}',
			'{"batch":true,"ok":false,"kind":"structural","error":"UnsupportedOperationException: batch failed"}',
			'noise',
		].join(NEWLINE),
	)
	assert.deepEqual(report, {
		results: [
			{ class: 'a.B', ok: true },
			{
				class: 'a.C',
				ok: false,
				kind: 'structural',
				error: 'UnsupportedOperationException: add method not implemented',
			},
			{ class: 'a.D', ok: false, kind: 'not-loaded', error: 'class not loaded' },
			{ class: 'a.E', ok: false, kind: 'failed', error: 'something unexpected' },
		],
		batch: { kind: 'structural', error: 'UnsupportedOperationException: batch failed' },
	})
	assert.equal(retryPerClass({ enhanced: false, mixinAgent: false }), true)
	assert.equal(retryPerClass({ enhanced: true, mixinAgent: false }), false)
	assert.equal(retryPerClass({ enhanced: false, mixinAgent: true }), false)
})

test('filters changed class files by modification time', () => {
	const files = [
		{ name: 'a.Old', path: 'a/Old.class', modified: 1000 },
		{ name: 'a.New', path: 'a/New.class', modified: 3000 },
	]
	assert.equal(changedSince(files, undefined).length, 2)
	assert.deepEqual(
		changedSince(files, 2000).map((file) => file.name),
		['a.New'],
	)
})

test('derives class names from the compiled output layout', async () => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-mc-classes-'))
	try {
		const nested = path.join(root, 'io', 'example')
		await mkdir(nested, { recursive: true })
		await writeFile(path.join(nested, 'Thing.class'), '')
		await writeFile(path.join(nested, 'Thing$Inner.class'), '')
		await writeFile(path.join(root, 'module-info.class'), '')
		const files = await classFilesUnder([root])
		assert.deepEqual(
			files.map((file) => file.name),
			['io.example.Thing', 'io.example.Thing$Inner'],
		)

		await assert.rejects(classFilesUnder([path.join(root, 'missing')]), /cannot read class path/)
		const other = path.join(root, 'other')
		await mkdir(path.join(other, 'io', 'example'), { recursive: true })
		await writeFile(path.join(other, 'io', 'example', 'Thing.class'), '')
		await assert.rejects(classFilesUnder([root, other]), /more than one input/)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('log output keeps ANSI styling instead of guessing from message text', () => {
	const spans = parseAnsi('\u001b[34m[12:00:00]\u001b[0m \u001b[32m[main/INFO]\u001b[0m msg\r\n')
	assert.deepEqual(spans, [
		{ text: '[12:00:00]', style: { color: 'blue' } },
		{ text: ' ', style: {} },
		{ text: '[main/INFO]', style: { color: 'green' } },
		{ text: ' msg\n', style: {} },
	])

	const styled = parseAnsi(
		'\u001b[1;31mfailed\u001b[22m still red\u001b[39m plain \u001b[38;5;3mwarn\u001b[0m\u001b[2K',
	)
	assert.deepEqual(styled, [
		{ text: 'failed', style: { color: 'red', bold: true } },
		{ text: ' still red', style: { color: 'red' } },
		{ text: ' plain ', style: {} },
		{ text: 'warn', style: { color: 'yellow' } },
	])

	assert.deepEqual(parseAnsi('a\u001b]0;title\u0007b\u001b[2Kc\r'), [{ text: 'abc', style: {} }])
})

test('program arguments stay one Gradle argument', () => {
	// The --args delivery is the one that writes them on the command line, so the
	// quoting rule belongs to it: one string, never several Gradle arguments.
	const args = gradleArgs({
		id: 'client',
		workspace: '/w',
		task: ':fabric:runClient',
		args: ['--username', 'Dev name'],
		quickPlay: { singleplayer: 'w', via: 'args' },
	})
	assert.deepEqual(args, [
		':fabric:runClient',
		'--console=plain',
		'--args=--quickPlaySingleplayer=w --username "Dev name"',
	])
})

test('a Windows batch wrapper receives one command line with quoted arguments', () => {
	const line = cmdCommandLine({
		file: 'C:\my mods\gradlew.bat',
		args: [':fabric:runClient', '--console=plain', '--args=--username Dev'],
	})
	assert.equal(line, '"C:\my mods\gradlew.bat" :fabric:runClient --console=plain "--args=--username Dev"')
})

test('a launch resolves the wrapper, the init script and the program arguments', () => {
	const launch = launchFor(
		{ id: 'c', workspace: '/w', task: ':run', args: ['--width', '1280'], debug: true, jdwpPort: 5099 },
		'/w/gradlew',
	)
	assert.equal(launch.file, '/w/gradlew')
	assert.deepEqual(launch.args.slice(0, 2), ['--init-script', initScriptPathOf('c')])
	// A run task may already carry program arguments (ModStitch puts the main class
	// there), so the defaults do not go near Gradle --args.
	assert.equal(
		launch.args.some((arg) => arg.startsWith('--args=')),
		false,
	)

	// A plain Gradle task still receives the init script, for ANSI log output.
	const plainLaunch = launchFor({ id: 's', workspace: '/w', task: ':runServer' }, '/w/gradlew')
	assert.deepEqual(plainLaunch.args.slice(0, 2), ['--init-script', initScriptPathOf('s')])

	// A debug instance can pass its own per-run init script instead of the shared path.
	const variantLaunch = launchFor(
		{ id: 's', workspace: '/w', task: ':runServer' },
		'/w/gradlew',
		'/tmp/s-variant.gradle',
	)
	assert.deepEqual(variantLaunch.args.slice(0, 2), ['--init-script', '/tmp/s-variant.gradle'])

	// Quick play is appended inside the build by default: --args would replace the
	// program arguments some projects configure, main class included.
	const quickPlayLaunch = launchFor(
		{ id: 'q', workspace: '/w', task: ':runClient', quickPlay: { singleplayer: 'dsh-dev' } },
		'/w/gradlew',
	)
	assert.deepEqual(quickPlayLaunch.args.slice(0, 2), ['--init-script', initScriptPathOf('q')])
	assert.equal(
		quickPlayLaunch.args.some((arg) => arg.startsWith('--args=')),
		false,
	)
	// The --args delivery is the opt-in for a build that sets no program arguments.
	const argsLaunch = launchFor(
		{
			id: 'q1',
			workspace: '/w',
			task: ':runClient',
			quickPlay: { singleplayer: 'dsh-dev', via: 'args' },
		},
		'/w/gradlew',
	)
	assert.equal(argsLaunch.args.at(-1), '--args=--quickPlaySingleplayer=dsh-dev')
	// A configuration's own arguments follow it in the same string.
	const bothLaunch = launchFor(
		{
			id: 'q2',
			workspace: '/w',
			task: ':runClient',
			args: ['--width', '1280'],
			quickPlay: { singleplayer: 'w', via: 'args' },
		},
		'/w/gradlew',
	)
	assert.equal(bothLaunch.args.at(-1), '--args=--quickPlaySingleplayer=w --width 1280')

	// The init script carries both injections: a JVM argument for the debugger and
	// a program argument for entering a world.
	const script = initScriptFor({
		id: 'c',
		workspace: '/w',
		task: ':runClient',
		debug: true,
		jdwpPort: 5099,
		quickPlay: { singleplayer: 'dsh-dev', via: 'init-script' },
	})
	assert.ok(script !== undefined)
	assert.match(script, /-agentlib:jdwp=transport=dt_socket,server=y,suspend=n,address=127.0.0.1:5099/)
	assert.match(script, /if \(path == ':runClient'\) \{/)
	assert.doesNotMatch(script, /name ==~/)
	assert.match(script, /argumentProviders\.add\(new CommandLineArgumentProvider\(\) \{/)
	assert.match(script, /Iterable<String> asArguments\(\) \{ return \[ '--quickPlaySingleplayer=dsh-dev' \] \}/)
	// A server run never gets the client's quick-play flags, but it does get the
	// logger setting that keeps the game's ANSI sequences in captured stdout.
	const serverScript = initScriptFor({
		id: 's',
		workspace: '/w',
		task: ':runServer',
		kind: 'server',
		quickPlay: { singleplayer: 'x' },
	})
	assert.ok(serverScript !== undefined)
	assert.match(serverScript, /-Dfabric\.log\.disableAnsi=false/)
	assert.match(serverScript, /if \(path == ':runServer'\) \{/)
	assert.doesNotMatch(serverScript, /quickPlay/)

	// A bare task name stays a name guard; a project path is compared exactly.
	const namedTask = initScriptFor({
		id: 'named',
		workspace: '/w',
		task: 'runClient',
		debug: true,
		jdwpPort: 5099,
	})
	assert.ok(namedTask !== undefined)
	assert.match(namedTask, /if \(name == 'runClient'\) \{/)

	// A raw command is outside Gradle's JavaExec, so there is no init script.
	assert.equal(initScriptFor({ id: 'raw', workspace: '/w', command: 'java -jar server.jar' }), undefined)
})

test('discoverStores asks git for the worktrees before walking directories', async (context) => {
	const { discoverStores } = await import('../src/run-store.ts')
	const { parseWorktreeList } = await import('../src/worktrees.ts')
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-stores-'))
	context.after(() => rm(root, { recursive: true, force: true }))

	const store = async (dir: string, ids: readonly string[]): Promise<void> => {
		await mkdir(path.join(dir, 'runs'), { recursive: true })
		for (const id of ids) {
			await writeFile(path.join(dir, 'runs', `${id}.json`), JSON.stringify({ task: `:${id}:runClient` }), 'utf8')
		}
	}

	// The configs live in worktrees; one of them sits outside the workspace, which
	// is exactly the case a directory walk cannot see.
	const outsideWorktree = await mkdtemp(path.join(os.tmpdir(), 'mcd-worktree-'))
	context.after(() => rm(outsideWorktree, { recursive: true, force: true }))
	await store(path.join(root, 'main', '.dsh', 'minecraft-dev'), ['client', 'server'])
	await store(path.join(outsideWorktree, '.dsh', 'minecraft-dev'), ['client'])
	// A separate clone below the workspace: no git relation, found by the walk.
	await store(path.join(root, 'sibling', '.dsh', 'minecraft-dev'), ['client'])

	const fromGit = await discoverStores(root, async () => [outsideWorktree, path.join(root, 'main'), root])
	const byRelative = new Map(fromGit.map((row) => [row.relative, row]))
	assert.equal(byRelative.get('')?.count, 0, 'the root itself is always reported')
	assert.equal(byRelative.get('main')?.count, 2)
	assert.equal(byRelative.get(outsideWorktree)?.count, 1, 'a worktree outside the workspace is named by its path')
	assert.equal(byRelative.has('sibling'), false, 'git answered, so the directory walk is not used')
})

test('discoverStores falls back to a walk when git knows nothing', async (context) => {
	const { discoverStores } = await import('../src/run-store.ts')
	const root = await mkdtemp(path.join(os.tmpdir(), 'mcd-stores-'))
	context.after(() => rm(root, { recursive: true, force: true }))
	await mkdir(path.join(root, 'main', '.dsh', 'minecraft-dev', 'runs'), { recursive: true })
	await writeFile(
		path.join(root, 'main', '.dsh', 'minecraft-dev', 'runs', 'client.json'),
		JSON.stringify({ task: ':client:runClient' }),
		'utf8',
	)
	await mkdir(path.join(root, 'node_modules', 'dep', '.dsh', 'minecraft-dev'), { recursive: true })

	const stores = await discoverStores(root, async () => [])
	const byRelative = new Map(stores.map((row) => [row.relative, row]))
	assert.equal(byRelative.get('main')?.count, 1)
	assert.equal(byRelative.has('node_modules/dep'), false, 'dependency trees are skipped')
})

test('parseWorktreeList reads the porcelain list and drops the bare entry', async () => {
	const { parseWorktreeList } = await import('../src/worktrees.ts')
	const text = [
		'worktree D:/repo/.bare',
		'bare',
		'',
		'worktree D:/repo/main',
		'HEAD f5073d3',
		'branch refs/heads/main',
		'',
		'worktree D:/elsewhere/feat',
		'HEAD 972f6ab',
		'branch refs/heads/feat',
		'',
	].join(String.fromCharCode(10))
	assert.deepEqual(parseWorktreeList(text), ['D:/repo/main', 'D:/elsewhere/feat'])
})

test('workspaceGroupRoot follows registered Workspace path nesting to the top group', async () => {
	const { workspaceGroupRoot } = await import('../src/workspace-group.ts')
	const workspaces = [
		{ path: 'D:/repo', title: 'zszm', sessionIds: [] },
		{ path: 'D:/repo/fix/panel-ui', title: 'panel-ui', sessionIds: ['panel-session'] },
		{ path: 'D:/repo/main', title: 'main', sessionIds: ['main-session'] },
		{ path: 'D:/elsewhere', title: 'elsewhere' },
	]
	// The Session's directory is a nested Workspace; DSH groups it under zszm.
	assert.deepEqual(workspaceGroupRoot(workspaces, 'panel-session', 'D:/repo/fix/panel-ui'), {
		path: 'D:/repo',
		title: 'zszm',
	})
	// Membership wins over a directory that sits under another Workspace.
	assert.deepEqual(workspaceGroupRoot(workspaces, 'main-session', 'D:/repo/fix/panel-ui'), {
		path: 'D:/repo',
		title: 'zszm',
	})
	// A Workspace with no registered ancestor is its own group.
	assert.deepEqual(workspaceGroupRoot(workspaces, 'loose-session', 'D:/elsewhere'), {
		path: 'D:/elsewhere',
		title: 'elsewhere',
	})
	// An unregistered directory no Workspace accounts for has no group.
	assert.equal(workspaceGroupRoot(workspaces, 'unknown', 'D:/outside'), undefined)
	// Path matching is case-insensitive for Windows paths and case-sensitive for POSIX ones.
	assert.deepEqual(workspaceGroupRoot([{ path: 'D:/Repo', title: 'zszm' }], '', 'd:/repo/main'), {
		path: 'D:/Repo',
		title: 'zszm',
	})
	// A missing title falls back to the directory name.
	assert.deepEqual(workspaceGroupRoot([{ path: '/repo' }], '', '/repo'), { path: '/repo', title: 'repo' })
})

test('storeTree roots checkouts at the DSH Workspace instead of the Session directory', async () => {
	const { storeTree } = await import('../src/store-tree.ts')
	const rows = storeTree(
		[
			{
				workspace: 'D:/repo/fix/panel-ui',
				title: 'panel-ui',
				count: 4,
				relative: '',
				groupRelative: 'fix/panel-ui',
			},
			{ workspace: 'D:/repo/main', title: 'main', count: 2, relative: 'D:/repo/main', groupRelative: 'main' },
			{
				workspace: 'D:/elsewhere/feat',
				title: 'feat',
				count: 1,
				relative: 'D:/elsewhere/feat',
				groupRelative: 'D:/elsewhere/feat',
			},
		],
		'outside',
		'zszm',
	)
	assert.deepEqual(
		rows.map((row) => [row.depth, row.label, row.count, row.workspace]),
		[
			[0, 'zszm', 6, null],
			[1, 'fix/panel-ui', 4, 'D:/repo/fix/panel-ui'],
			[1, 'main', 2, 'D:/repo/main'],
			[0, 'outside', 1, null],
			[1, 'feat', 1, 'D:/elsewhere/feat'],
		],
	)
})

test('visibleStoreTreeRows folds a path group without dropping its siblings', async () => {
	const { storeTree, visibleStoreTreeRows } = await import('../src/store-tree.ts')
	const rows = storeTree(
		[
			{ workspace: 'D:/repo/feat/a', title: 'a', count: 1, relative: 'feat/a', groupRelative: 'feat/a' },
			{ workspace: 'D:/repo/feat/b', title: 'b', count: 2, relative: 'feat/b', groupRelative: 'feat/b' },
			{ workspace: 'D:/repo/main', title: 'main', count: 3, relative: 'main', groupRelative: 'main' },
		],
		'outside',
		'zszm',
	)
	const feat = rows.find((row) => row.label === 'feat')
	assert.deepEqual(
		rows.map((row) => [row.depth, row.label]),
		[
			[0, 'zszm'],
			[1, 'feat'],
			[2, 'a'],
			[2, 'b'],
			[1, 'main'],
		],
	)
	assert.deepEqual(
		visibleStoreTreeRows(rows, new Set([feat?.key ?? ''])).map((row) => row.label),
		['zszm', 'feat', 'main'],
	)
	assert.deepEqual(
		visibleStoreTreeRows(rows, new Set(['root'])).map((row) => row.label),
		['zszm'],
	)
	// A worktree key in the collapse set does not hide its row; only path groups fold.
	assert.deepEqual(
		visibleStoreTreeRows(rows, new Set(['root/main'])).map((row) => row.label),
		rows.map((row) => row.label),
	)
})

test('storeTree marks a deleted checkout that still has live runs', async () => {
	const { storeTree } = await import('../src/store-tree.ts')
	const rows = storeTree(
		[
			{
				workspace: 'D:/repo/fix/panel-ui',
				title: 'panel-ui',
				count: 1,
				relative: '',
				groupRelative: 'fix/panel-ui',
			},
			{
				workspace: 'D:/repo/main',
				title: 'main',
				count: 2,
				relative: 'D:/repo/main',
				groupRelative: 'main',
				removed: true,
			},
		],
		'outside',
		'zszm',
	)
	const main = rows.find((row) => row.label === 'main')
	assert.equal(main?.removed, true)
	assert.equal(rows.find((row) => row.label === 'fix/panel-ui')?.removed, undefined)
})

test('storeTree nests the checkouts of the workspace and files the outside ones apart', async () => {
	const { storeTree } = await import('../src/store-tree.ts')
	const rows = storeTree(
		[
			{ workspace: 'D:/repo', title: '', count: 0, relative: '' },
			{ workspace: 'D:/repo/main', title: 'main', count: 6, relative: 'main' },
			{ workspace: 'D:/repo/devdocs', title: 'devdocs', count: 0, relative: 'devdocs' },
			{ workspace: 'D:/elsewhere/feat-x', title: 'feat-x', count: 2, relative: 'D:/elsewhere/feat-x' },
		],
		'outside',
	)
	assert.deepEqual(
		rows.map((row) => [row.depth, row.label, row.count, row.workspace]),
		[
			[0, 'repo', 0, 'D:/repo'],
			[1, 'devdocs', 0, 'D:/repo/devdocs'],
			[1, 'main', 6, 'D:/repo/main'],
			[1, 'outside', 2, null],
			[2, 'feat-x', 2, 'D:/elsewhere/feat-x'],
		],
	)
	// An outside checkout shows where it lives, since its row cannot say it by nesting.
	assert.equal(rows[4]?.detail, 'D:/elsewhere')
})

test('storeTree folds unary paths and an empty root into one row', async () => {
	const { storeTree } = await import('../src/store-tree.ts')
	const rows = storeTree(
		[
			{ workspace: 'D:/repo', title: '', count: 0, relative: '' },
			{ workspace: 'D:/repo/feat/plugin-smoke', title: 'plugin-smoke', count: 2, relative: 'feat/plugin-smoke' },
		],
		'outside',
	)
	assert.deepEqual(
		rows.map((row) => [row.depth, row.label, row.count, row.workspace]),
		[[0, 'repo/feat/plugin-smoke', 2, 'D:/repo/feat/plugin-smoke']],
	)
})

test('storeTree nests a store found two levels down and hides the grouping row when empty', async () => {
	const { storeTree } = await import('../src/store-tree.ts')
	const rows = storeTree(
		[
			{ workspace: '/repo', title: '', count: 1, relative: '' },
			{ workspace: '/repo/worktrees/feat', title: 'feat', count: 3, relative: 'worktrees/feat' },
		],
		'outside',
	)
	assert.deepEqual(
		rows.map((row) => [row.depth, row.label, row.count]),
		[
			[0, 'repo', 1],
			[1, 'worktrees/feat', 3],
		],
	)
})

test('quick play args name exactly one target', async () => {
	const { quickPlayArgs } = await import('../src/world.ts')
	assert.deepEqual(quickPlayArgs(undefined), [])
	assert.deepEqual(quickPlayArgs({ singleplayer: 'dev-world' }), ['--quickPlaySingleplayer=dev-world'])
	assert.deepEqual(quickPlayArgs({ multiplayer: 'localhost:25565' }), ['--quickPlayMultiplayer', 'localhost:25565'])
	assert.deepEqual(quickPlayArgs({ path: 'C:/tmp/quickplay' }), ['--quickPlayPath', 'C:/tmp/quickplay'])
	// A save and a server at once has no meaning; the client refuses it too.
	assert.throws(() => quickPlayArgs({ singleplayer: 'w', multiplayer: 'h:1' }), /mutually exclusive/)
	// The file form only applies when neither target was named.
	assert.deepEqual(quickPlayArgs({ singleplayer: 'w', path: 'ignored' }), ['--quickPlaySingleplayer=w'])
})

test('a save is never written by the plugin: the plan is reuse, copy, cache, generate', async () => {
	const { cacheKeyOf, serverGameDirOf, serverPropertiesFor, serverTaskOf, settingsOf } =
		await import('../src/save-gen.ts')

	// The server task follows the project's own naming; a project may also say it.
	assert.equal(serverTaskOf(':1.20.1-forge:runClient', undefined), ':1.20.1-forge:runServer')
	assert.equal(serverTaskOf(':1.21.1-fabric:runClient', undefined), ':1.21.1-fabric:runServer')
	assert.equal(serverTaskOf('runClient', undefined), 'runServer')
	assert.equal(serverTaskOf('runClient', ':custom:server'), ':custom:server')
	assert.equal(serverTaskOf('someTask', undefined), undefined)

	// ModDevGradle keeps the server beside the client's directory unless told otherwise.
	// ModDevGradle keeps the server beside the client's directory unless told otherwise.
	assert.equal(serverGameDirOf('/w', path.join('/w', 'run'), undefined), path.join('/w', 'run', 'server'))
	// A relative directory belongs to the workspace, not to this process.
	assert.equal(serverGameDirOf('/w', path.join('/w', 'run'), 'run'), path.join('/w', 'run'))
	assert.equal(serverGameDirOf('/w', path.join('/w', 'run'), '/abs'), '/abs')

	// The properties are plain settings, no version of the save format among them.
	const properties = serverPropertiesFor({
		levelName: 'dsh-gen-probe',
		flat: true,
		seed: 'dsh',
		gamemode: 'creative',
		rconPort: 25580,
		rconPassword: 'secret',
	})
	assert.match(properties, /^level-name=dsh-gen-probe$/m)
	assert.match(properties, /^level-seed=dsh$/m)
	assert.match(properties, /^gamemode=creative$/m)
	assert.match(properties, /^generate-structures=false$/m)
	assert.match(properties, /^online-mode=false$/m)
	assert.match(properties, /^enable-rcon=true$/m)
	assert.match(properties, /^rcon.port=25580$/m)
	assert.match(properties, /^rcon.password=secret$/m)

	// A cache key is a directory name, one per target.
	assert.equal(cacheKeyOf(':1.20.1-forge:runClient'), '1.20.1-forge-runClient')
	assert.equal(cacheKeyOf(undefined), 'run')
	assert.equal(settingsOf({ seed: '7', gamemode: 'survival' }, 'n', 1, 'p').seed, '7')
})

test('readiness follows a client from launch to the world', async () => {
	const { readReadiness } = await import('../src/readiness.ts')
	const log = [
		'[12:00:00] [main/INFO]: Loading Minecraft 1.20.1 with Fabric Loader 0.15.0',
		'[12:00:02] [Render thread/INFO]: Backend library: LWJGL version 3.3.2',
		'[12:00:03] [Render thread/INFO]: OpenAL initialized on device Speakers',
		'[12:00:10] [Render thread/INFO]: Starting integrated minecraft server version 1.20.1',
		'[12:00:12] [Server thread/INFO]: Preparing spawn area: 45%',
		'[12:00:14] [Render thread/INFO]: Time elapsed: 2100 ms',
		'[12:00:14] [Render thread/INFO]: Loaded 1234 advancements',
		'[12:00:15] [Server thread/INFO]: Player487[local:E:fa27b509] logged in with entity id 1 at (9.5, -60.0, -5.5)',
	].join(NEWLINE)
	const readiness = readReadiness(log)
	assert.equal(readiness.phase, 'in-world')
	assert.equal(readiness.crashed, false)
	assert.deepEqual(readiness.markers, ['window', 'title', 'loading-world', 'in-world'])
})

test('a world still being joined is not a world joined', async () => {
	const { readReadiness } = await import('../src/readiness.ts')
	// The join sequence stops here: the client was still putting the player in
	// the world when the run ended, so nothing has been entered yet.
	const log = [
		'[12:00:10] [Render thread/INFO]: OpenAL initialized on device Speakers',
		'[12:00:13] [Server thread/INFO]: Starting integrated minecraft server version 1.21.1',
		'[12:00:14] [Server thread/INFO]: Preparing start region for dimension minecraft:overworld',
		'[12:00:14] [Render thread/INFO]: Loaded 1399 advancements',
		'[12:00:14] [Server thread/INFO]: Changing view distance to 16, from 10',
	].join(NEWLINE)
	const readiness = readReadiness(log)
	assert.equal(readiness.phase, 'loading-world')
	assert.equal(readiness.markers.includes('in-world'), false)
})

test('a crash is read from the log, with the report path when it names one', async () => {
	const { readReadiness, outcomeOf } = await import('../src/readiness.ts')
	const log = [
		'[12:00:03] [Render thread/INFO]: OpenAL initialized',
		'[12:00:30] [Render thread/ERROR]: Exception in thread "Render thread"',
		'---- Minecraft Crash Report ----',
		'// I bet Cylons would not crash the game like this.',
		'This crash report has been saved to: /home/dev/run/crash-reports/crash-2026-01-01_12.00.31-client.txt',
	].join(NEWLINE)
	const readiness = readReadiness(log)
	assert.equal(readiness.crashed, true)
	assert.equal(readiness.errorLines, 1)
	assert.match(readiness.lastError ?? '', /Exception in thread "Render thread"/)
	assert.ok((readiness.crashReport ?? '').endsWith('-client.txt'), readiness.crashReport)
	// A crash is never a normal exit, whatever the process ends up returning.
	assert.equal(outcomeOf(readiness, true, undefined, null), 'failed')
	assert.equal(outcomeOf(readiness, false, 'in-world', 1), 'failed')
})

test('a dedicated server is ready at its Done line', async () => {
	const { readReadiness } = await import('../src/readiness.ts')
	const log = '[12:00:20] [Server thread/INFO]: Done (12.345s)! For help, type "help"'
	const readiness = readReadiness(log, 'server')
	assert.equal(readiness.serverReady, true)
})

test('a Gradle dev run announces its Done line behind a logger name', async () => {
	const { readReadiness } = await import('../src/readiness.ts')
	const log = '[23:44:40] [Server thread/INFO] (Minecraft) Done (4.163s)! For help, type "help"'
	assert.equal(readReadiness(log, 'server').serverReady, true)
})

test('a wait that expires is incomplete, not a failure', async () => {
	const { outcomeOf, readReadiness } = await import('../src/readiness.ts')
	const early = readReadiness('[12:00:03] [Render thread/INFO]: OpenAL initialized')
	// Still starting: the caller has to keep watching.
	assert.equal(outcomeOf(early, true, 'in-world', null), 'running')
	// Gone without ever getting there: incomplete, which is not a pass.
	assert.equal(outcomeOf(early, false, 'in-world', 0), 'incomplete')
	// Nothing asked: a clean exit is a finished run, a non-zero one is a failure.
	assert.equal(outcomeOf(early, false, undefined, 0), 'completed')
	assert.equal(outcomeOf(early, false, undefined, 1), 'failed')
	assert.equal(outcomeOf(early, true, undefined, null), 'running')
	// A rejected login has already failed its purpose while the process is alive.
	assert.equal(
		outcomeOf({ ...early, blocked: 'You are not white-listed on this server!' }, true, 'in-world', null),
		'failed',
	)
	// Reaching the requested phase before a later disconnect still completes it.
	assert.equal(
		outcomeOf(
			{ ...early, phase: 'in-world', blocked: 'You are not white-listed on this server!' },
			true,
			'in-world',
			null,
		),
		'ready',
	)
})

test('the config file carries the world it opens and refuses half of it', async () => {
	const { validateConfigFile } = await import('../src/runs.ts')
	const ok = validateConfigFile({
		task: ':runClient',
		quickPlay: { singleplayer: 'dsh-dev' },
		world: { from: '@builtin', gamemode: 'survival', seed: '1', flat: true },
	})
	assert.equal(ok.error, undefined)
	assert.deepEqual(ok.config?.quickPlay, { singleplayer: 'dsh-dev' })
	assert.equal(ok.config?.world?.gamemode, 'survival')

	const noWorld = validateConfigFile({ task: ':runClient', world: {} })
	assert.match(noWorld.error ?? '', /world needs quickPlay.singleplayer/)
	const both = validateConfigFile({
		task: ':runClient',
		quickPlay: { singleplayer: 'a', multiplayer: 'b:1' },
	})
	assert.match(both.error ?? '', /mutually exclusive/)
	const badMode = validateConfigFile({
		task: ':runClient',
		quickPlay: { singleplayer: 'a' },
		world: { gamemode: 'adventure' },
	})
	assert.match(badMode.error ?? '', /gamemode/)
})

test('advancements loaded before the world starts are not the world', async () => {
	const { readReadiness } = await import('../src/readiness.ts')
	// This is the order a 1.20.1 client actually writes: advancements load while the
	// title screen is still up, so the line alone must not mean "in world".
	const early = readReadiness(
		[
			'[18:42:58] [Render thread/INFO] (Minecraft) Loaded 1271 advancements',
			'[18:42:58] [Server thread/INFO] (Minecraft) Starting integrated minecraft server version 1.20.1',
		].join(NEWLINE),
	)
	assert.equal(early.phase, 'loading-world')

	const joined = readReadiness(
		[
			'[18:42:58] [Render thread/INFO] (Minecraft) Loaded 1271 advancements',
			'[18:42:58] [Server thread/INFO] (Minecraft) Starting integrated minecraft server version 1.20.1',
			'[18:43:05] [Server thread/INFO] (Minecraft) Player681[local:E:4d98134a] logged in with entity id 3 at (-1.5, 4.0, -4.5)',
		].join(NEWLINE),
	)
	assert.equal(joined.phase, 'in-world')

	// A Chinese client translates the progress component but not the engine lines.
	const localized = readReadiness(
		[
			'[18:42:58] [Server thread/INFO] (Minecraft) Starting integrated minecraft server version 1.20.1',
			'[18:43:00] [Render thread/INFO] (Minecraft) 准备生成区域中：36%',
			'[18:43:05] [Server thread/INFO] (Minecraft) Player681加入了游戏',
		].join(NEWLINE),
	)
	assert.equal(localized.phase, 'in-world')
})

test('a log read keeps what the filter matches, newest last', async () => {
	const { lineFilter, selectLines } = await import('../src/run-service.ts')
	const log = ['INFO loading', 'ERROR no particle', 'INFO ok', 'error again'].join(NEWLINE)
	assert.deepEqual(selectLines(log, 10, 'error'), ['ERROR no particle', 'error again'])
	// A /regex/ filter is a real expression, flags included.
	assert.deepEqual(selectLines(log, 10, '/^INFO/'), ['INFO loading', 'INFO ok'])
	assert.deepEqual(selectLines(log, 10, '/^error a/'), ['error again'])
	// Without a filter a read is a tail: everything non-empty, capped at `lines`.
	assert.deepEqual(selectLines(log, 1), ['error again'])
	assert.equal(selectLines(log, 100).length, 4)
	assert.equal(lineFilter(undefined)('anything'), true)
	assert.equal(lineFilter('')('anything'), true)
})

test('the capture script finds a game from a pid and retries a blank frame', async () => {
	const { captureScriptSource, captureScriptPath } = await import('../src/capture.ts')
	const script = captureScriptSource()
	// The pid is the unit: the named process and everything it started are searched.
	assert.match(script, /\[Parameter\(Mandatory = \$true\)\]\[int\] \$ProcessId/)
	assert.match(script, /\$queue\.Enqueue\(\$ProcessId\)/)
	assert.match(script, /Get-CimInstance Win32_Process/)
	// The game is a grandchild through the Gradle daemon, so a window is also found
	// by the project in the command line.
	assert.match(script, /CommandLine\.IndexOf\(\$_, \[StringComparison\]::OrdinalIgnoreCase\)/)
	// Both backends, in order: a window that draws nothing into the device context
	// has to be captured from the screen instead of returned as a white rectangle.
	assert.match(script, /PrintWindow\(hWnd, hdc, 2\)/)
	assert.match(script, /CopyFromScreen/)
	assert.match(script, /function Test-Blank/)
	// A forced backend skips the other one: screen always sees the desktop,
	// print-window refuses to steal focus even when the window draws nothing.
	assert.match(script, /\[ValidateSet\('auto', 'print-window', 'screen'\)\]\[string\] \$Mode = 'auto'/)
	assert.match(script, /\$Mode -ne 'screen'/)
	assert.match(script, /\$Mode -ne 'print-window'/)
	// The output is what the caller parses, so it names the backend and the size.
	assert.match(script, /Write-Output "ok \$backend/)
	assert.ok(captureScriptPath().endsWith('window.ps1'))
})

test('an rcon packet survives splitting across chunks', async () => {
	const { decodePackets, encodePacket, RCON_TYPE } = await import('../src/rcon.ts')
	const first = encodePacket({ id: 2, type: RCON_TYPE.execCommand, body: 'list' })
	const second = encodePacket({ id: 3, type: RCON_TYPE.execCommand, body: 'say hi' })
	const stream = Buffer.concat([first, second])

	// A socket delivers whatever arrived, so a partial packet has to be kept.
	const early = decodePackets(stream.subarray(0, 7))
	assert.equal(early.packets.length, 0)
	assert.equal(early.rest.length, 7)

	const whole = decodePackets(stream)
	assert.deepEqual(
		whole.packets.map((packet) => [packet.id, packet.type, packet.body]),
		[
			[2, RCON_TYPE.execCommand, 'list'],
			[3, RCON_TYPE.execCommand, 'say hi'],
		],
	)
	assert.equal(whole.rest.length, 0)
})

test('server.properties keeps its other settings when rcon is switched on', async () => {
	const { updateServerProperties, generateRconPassword } = await import('../src/rcon.ts')
	const text = updateServerProperties('motd=hello\nenable-rcon=false\nrcon.port=1\n', {
		enabled: true,
		port: 25575,
		password: 'secret',
	})
	assert.match(text, /^motd=hello$/m)
	assert.match(text, /^enable-rcon=true$/m)
	assert.match(text, /^rcon\.port=25575$/m)
	assert.match(text, /^rcon\.password=secret$/m)
	// An empty file becomes just the three settings, without blank lines.
	assert.equal(
		updateServerProperties('', { enabled: true, port: 1, password: 'p' }),
		'enable-rcon=true\nrcon.port=1\nrcon.password=p\n',
	)
	assert.equal(generateRconPassword().length, 24)
})

test('a command reaches a server that answers rcon and a wrong password is refused', async () => {
	const { createServer } = await import('node:net')
	const { decodePackets, encodePacket, RCON_TYPE, rconCommand } = await import('../src/rcon.ts')

	// A stand-in for the server: the real one acknowledges authentication with an
	// empty response packet echoing the request id, then answers the command.
	const server = createServer((socket) => {
		let pending: Buffer = Buffer.alloc(0)
		socket.on('data', (chunk: Buffer) => {
			pending = Buffer.concat([pending, chunk])
			const decoded = decodePackets(pending)
			pending = decoded.rest
			for (const packet of decoded.packets) {
				if (packet.type === RCON_TYPE.authResponse) {
					const correct = packet.body === 'secret'
					socket.write(encodePacket({ id: correct ? packet.id : -1, type: RCON_TYPE.responseValue, body: '' }))
					continue
				}
				if (packet.type === RCON_TYPE.execCommand) {
					socket.write(encodePacket({ id: packet.id, type: RCON_TYPE.responseValue, body: `ran: ${packet.body}` }))
				}
			}
		})
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	const address = server.address()
	const port = typeof address === 'object' && address !== null ? address.port : 0
	try {
		const answered = await rconCommand({ port, password: 'secret', command: 'list' })
		assert.deepEqual(answered.responses, ['ran: list'])
		await assert.rejects(rconCommand({ port, password: 'wrong', command: 'list' }), /authentication failed/)
	} finally {
		server.close()
	}
})

test('the loader config keeps every other setting when warnings are switched off', async () => {
	const { loaderOf, onboardingOn, warningsVisible, withLoadWarningsOff, withOnboardingOff } =
		await import('../src/client-config.ts')
	const forge = 'x = 1\n[client]\nshowLoadWarnings = true\nfoo = 2\n[other]\nshowLoadWarnings = true\n'
	const off = withLoadWarningsOff(forge, 'forge')
	// Only the key inside [client] changes; the same name in another table stays.
	assert.equal(off, 'x = 1\n[client]\nshowLoadWarnings = false\nfoo = 2\n[other]\nshowLoadWarnings = true\n')
	assert.equal(warningsVisible(forge, 'forge'), true)
	assert.equal(warningsVisible(off, 'forge'), false)

	// NeoForge keeps the key at the top level and has no table.
	assert.equal(
		withLoadWarningsOff('#comment\nenhancedLighting = true\nshowLoadWarnings = true\n', 'neoforge'),
		'#comment\nenhancedLighting = true\nshowLoadWarnings = false\n',
	)
	// A file that does not exist yet becomes the smallest one that works.
	assert.equal(withLoadWarningsOff('', 'neoforge'), 'showLoadWarnings = false\n')
	assert.equal(withLoadWarningsOff('', 'forge'), '[client]\nshowLoadWarnings = false\n')

	// The loader comes from the version directory, then from a config left behind.
	assert.equal(loaderOf(':1.20.1-forge:runClient', []), 'forge')
	assert.equal(loaderOf(':26.3-neoforge:runClient', []), 'neoforge')
	assert.equal(loaderOf(':1.20.1-fabric:runClient', []), undefined)
	assert.equal(loaderOf(':1.20.1-fabric:runClient', ['neoforge-client.toml']), 'neoforge')
	// A game directory can hold both files once two loaders ran in it; the task wins.
	assert.equal(loaderOf(':1.20.1-forge:runClient', ['neoforge-client.toml', 'forge-client.toml']), 'forge')
})

test('a normal world is asked for by level-type, not silently flattened', async () => {
	const { serverPropertiesFor, settingsOf } = await import('../src/save-gen.ts')
	const properties = (flat: boolean): string =>
		serverPropertiesFor(settingsOf({ flat }, 'probe', 25575, 'secret'))
			.split('\n')
			.filter((line) => line.startsWith('level-type'))
			.join(' ')
	assert.match(properties(true), /flat/)
	assert.match(properties(false), /normal/)
	assert.doesNotMatch(properties(false), /flat/)
})
