/**
 * Offline smoke test: mounts the built plugin into a fake host, keeps the tool
 * surface within budget, registers the bundled skills from the build output,
 * and runs the local Java scan for real. The version tool is exercised only
 * through its cancellation path, which needs no network.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { projectToolSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { apply } from '../src/index.ts'

// Plugin startup restores persisted run records; keep the test away from the
// real DSH home and its active runs.
const SMOKE_HOME = mkdtempSync(path.join(os.tmpdir(), 'dsh-mc-smoke-'))
process.env.DSH_HOME = SMOKE_HOME
process.on('exit', () => rmSync(SMOKE_HOME, { recursive: true, force: true }))

/** tools/list byte budget: descriptions only grow, and every byte reaches every caller. */
const SURFACE_BUDGET = 6_000

const registered: Array<{ definition: ToolDefinition; when?: (context: { agent?: unknown }) => boolean }> = []
const listeners = new Map<string, (...args: any[]) => void>()
const agents = new Map<string, { session: object }>()
const skills: Array<{ name: string; resourceBase?: { kind: string; path: string } }> = []
const host = {
	tools: {
		register: (definition: ToolDefinition, options?: { when?: (context: { agent?: unknown }) => boolean }) => {
			registered.push({ definition, ...(options?.when === undefined ? {} : { when: options.when }) })
			return () => {}
		},
	},
	on: (event: string, listener: (...args: any[]) => void) => {
		listeners.set(event, listener)
		return () => {}
	},
	get: (name: string) => (name === 'agents' ? { get: (id: string) => agents.get(id) } : undefined),
	// The host entry registers the bundled skills when the composition supplies
	// the skills registry, which is the only path left for a third-party bundle.
	// The plugin registers skills from a child fiber that waits for the registry.
	inject: (deps: string[], callback: (scope: unknown) => void) => {
		if (!deps.includes('skills')) return
		callback({
			get: (service: string) =>
				service === 'skills'
					? {
							register: (skill: { name: string; resourceBase?: { kind: string; path: string } }) => {
								skills.push(skill)
								return () => {}
							},
						}
					: undefined,
		})
	},
}
apply(host as unknown as Parameters<typeof apply>[0])

assert.deepEqual(registered.map(({ definition }) => definition.name).sort(), [
	'mc_hotswap',
	'mc_java',
	'mc_run',
	'mc_versions',
])
assert.ok(
	registered.every(({ when }) => typeof when === 'function'),
	'every tool is skill-activated',
)

let surface = 0
for (const { definition } of registered) {
	surface += Buffer.byteLength(JSON.stringify(projectToolSchema(definition, false)))
}
assert.ok(surface <= SURFACE_BUDGET, `tools/list surface is ${surface} bytes, budget is ${SURFACE_BUDGET}`)

const versions = registered.find(({ definition }) => definition.name === 'mc_versions')?.definition
const java = registered.find(({ definition }) => definition.name === 'mc_java')?.definition
assert.ok(versions)
assert.ok(java)

// The host entry resolves the bundled skill directory from its own module URL,
// so a wrong relative path fails here instead of at install time.
const skillNames = skills.map((skill) => skill.name)
assert.deepEqual(skillNames, ['minecraft-dev-tools', 'minecraft-je-dev'])
assert.ok(
	skills.every((skill) => skill.resourceBase?.kind === 'directory' && skill.resourceBase.path.length > 0),
	'every registered skill points at its directory',
)

const when = registered[0].when!
const fresh = { session: { requestHeader: () => ({ tools: [] }) } }
assert.equal(when({ agent: fresh }), false, 'tools stay hidden before a skill loads')
listeners.get('tools/result')!(
	{ agent: fresh, name: 'skill', arguments: { name: 'minecraft-dev-tools' } },
	{ isError: false },
)
assert.equal(when({ agent: fresh }), true, 'loading the tools skill admits them')
const resumed = { session: { requestHeader: () => ({ tools: [{ name: 'mc_run' }] }) } }
assert.equal(when({ agent: resumed }), true, 'a resumed session keeps the admitted tools')
const session = { id: 's1' }
const invoked = { session }
agents.set('s1', invoked)
listeners.get('session/event')!(session, {
	type: 'user/message',
	data: { source: { kind: 'skill-invocation', name: 'minecraft-je-dev' } },
})
assert.equal(when({ agent: invoked }), true, 'a skill invocation gesture admits them too')

// A cancelled call must fail instead of running to completion.
const aborted = new AbortController()
aborted.abort()
await assert.rejects(versions.execute({}, { signal: aborted.signal } as never))
await assert.rejects(java.execute({}, { signal: aborted.signal } as never))

// The local scan runs for real; its output must match the declared schema.
const live = await java.execute({}, { signal: AbortSignal.timeout(60_000) } as never)
assert.deepEqual(validateJsonSchemaValue(java.output.schema, live as never, ''), [])
const text = java.output
	.render({}, live as never)
	.map((block) => ('text' in block ? block.text : ''))
	.join('\n')
assert.ok(text.length > 0)

console.log(`smoke: ok (tools/list ${surface} bytes)`)
