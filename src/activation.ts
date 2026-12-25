/**
 * Skill-activated tool admission: the plugin's tools stay out of the request
 * until the session loads one of its skills.
 *
 * The mark lives in memory per Agent; a resumed or forked session keeps its
 * tools through the previous request's tool declarations.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ToolActivationContext } from '@deepseek-ai/dsh-tools'
import { serviceOf } from './services.ts'

/** Skills whose loading admits the plugin's tools from the following step. */
export const ACTIVATION_SKILLS = ['minecraft-dev-tools', 'minecraft-je-dev'] as const

/** Every model-facing tool whose admission this module controls. */
export const ACTIVATION_TOOLS = ['mc_versions', 'mc_java', 'mc_hotswap', 'mc_run'] as const

export type ToolGate = (context: ToolActivationContext) => boolean

interface AgentLike {
	session?: {
		requestHeader?: () => { tools?: readonly { name?: unknown }[] } | undefined
	}
}

interface EventLike {
	type?: unknown
	data?: {
		source?: { kind?: unknown; name?: unknown }
	}
}

export function createToolGate(ctx: Context): ToolGate {
	const skills = new Set<string>(ACTIVATION_SKILLS)
	const tools = new Set<string>(ACTIVATION_TOOLS)
	const marked = new WeakSet<object>()
	const host = ctx as unknown as {
		on?: (event: string, listener: (...args: any[]) => void) => unknown
	}

	host.on?.('tools/result', (exec, result) => {
		if (exec?.agent === undefined || exec.name !== 'skill' || result?.isError === true) return
		const args = exec.arguments
		if (typeof args === 'object' && args !== null && 'name' in args) {
			const name = (args as { name?: unknown }).name
			if (typeof name === 'string' && skills.has(name)) marked.add(exec.agent)
		}
	})

	host.on?.('session/event', (session, event: EventLike) => {
		if (event?.type !== 'user/message') return
		const source = event.data?.source
		if (source?.kind !== 'skill-invocation' || typeof source.name !== 'string' || !skills.has(source.name)) return
		const agents = serviceOf<{ get?: (id: string) => AgentLike | undefined }>(ctx, 'agents')
		const agent = session?.id === undefined ? undefined : agents?.get?.(session.id)
		if (agent !== undefined && (agent as { session?: unknown }).session === session) marked.add(agent)
	})

	host.on?.('agent/disposed', (payload) => {
		const agent = payload?.agent
		if (agent !== null && typeof agent === 'object') marked.delete(agent)
	})

	return (context) => {
		const agent = context?.agent as (AgentLike & object) | undefined
		if (agent === undefined || agent === null) return false
		if (marked.has(agent)) return true
		// Native request headers retain the tool declarations across resume/fork.
		const previous = agent.session?.requestHeader?.()?.tools
		return Array.isArray(previous) && previous.some((tool) => typeof tool?.name === 'string' && tools.has(tool.name))
	}
}
