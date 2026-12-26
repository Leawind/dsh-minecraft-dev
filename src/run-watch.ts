/**
 * Async phase watches for `mc_run`: one DSH background job per requested
 * phase. The job is owned by the calling agent, so its completion notice is
 * the notification and the session's disposal cleans it up; this plugin does
 * not keep a separate watch registry.
 */

import type { Context } from '@deepseek-ai/cordis'
import { waitForPhase } from './run-service.ts'
import type { RunState } from './run-service.ts'
import type { RunRecord } from './run-state.ts'
import type { Phase } from './readiness.ts'

/** Phases a watch can name, as accepted by the tool schema. */
export const WATCH_PHASES = ['window', 'title', 'loading-world', 'in-world', 'connected', 'ready'] as const

export type WatchPhase = Phase | 'ready'

/** A requested phase and the readiness phase whose arrival ends the wait. */
export interface WatchTarget {
	/** Canonical, caller-facing phase; `connected` becomes `in-world`. */
	readonly phase: WatchPhase
	/** Readiness phase to wait for; a server's `ready` is read through `in-world`. */
	readonly wanted: Phase
}

export interface WatchRegistration {
	readonly phase: WatchPhase
	readonly jobId: string
}

type WatchJobStatus = 'completed' | 'killed' | 'failed'

interface WatchJobOutcome {
	status: WatchJobStatus
	detail?: string
	result?: string
}

interface WatchJobHandle {
	readonly id: string
}

interface WatchJobHooks {
	cancel(reason?: string): void
	done: Promise<WatchJobOutcome>
}

interface WatchJobSpec {
	kind: string
	label: string
	owner: string
	toolCall?: { callId: string; rootCallId: string }
	run(job: WatchJobHandle): WatchJobHooks
}

/** The subset of the DSH job registry this module uses. */
export interface WatchJobRegistry {
	start(spec: WatchJobSpec): string
	kill(id: string, caller?: string, reason?: string): unknown
}

const WATCH_KIND = 'mc-watch'
const CLIENT_PHASES: readonly string[] = ['window', 'title', 'loading-world', 'in-world']
const CLIENT_WATCH_TEXT = 'window, title, loading-world, in-world, connected'

/** Read the optional DSH job service from this plugin's context. */
export function watchJobRegistry(ctx: Context): WatchJobRegistry | undefined {
	const registry = ctx.get('jobs') as Partial<WatchJobRegistry> | undefined
	if (registry === undefined || typeof registry.start !== 'function' || typeof registry.kill !== 'function') {
		return undefined
	}
	return registry as WatchJobRegistry
}

/** Validate and canonicalize the phases a caller wants to watch. */
export function watchTargetsOf(kind: RunRecord['kind'], phases: readonly unknown[]): WatchTarget[] {
	const targets = new Map<WatchPhase, WatchTarget>()
	for (const raw of phases) {
		if (typeof raw !== 'string') throw new Error('watch phases must be strings')
		const phase = raw === 'connected' ? 'in-world' : raw
		if (kind === 'server') {
			if (phase !== 'ready') {
				throw new Error(`server watch phases: ready (got "${raw}")`)
			}
			targets.set('ready', { phase: 'ready', wanted: 'in-world' })
			continue
		}
		if (phase === 'ready') {
			throw new Error(`client watch phases: ${CLIENT_WATCH_TEXT}`)
		}
		if (!CLIENT_PHASES.includes(phase)) {
			throw new Error(
				`unknown watch phase "${raw}"; client watch phases: ${CLIENT_WATCH_TEXT}; server watch phases: ready`,
			)
		}
		targets.set(phase as Phase, { phase: phase as Phase, wanted: phase as Phase })
	}
	if (targets.size === 0) throw new Error('watch requires at least one phase')
	return [...targets.values()]
}

/** Register one owned job per target and return their job ids. */
export function registerRunWatches(options: {
	registry: WatchJobRegistry
	owner: string
	toolCall?: { callId: string; rootCallId: string }
	record: RunRecord
	targets: readonly WatchTarget[]
	timeoutMs: number
}): WatchRegistration[] {
	const started: WatchRegistration[] = []
	try {
		for (const target of options.targets) {
			const jobId = options.registry.start({
				kind: WATCH_KIND,
				label: `${options.record.configId} (${options.record.runId}) until ${target.phase}`,
				owner: options.owner,
				...(options.toolCall === undefined ? {} : { toolCall: options.toolCall }),
				run: () => watchPhase(options.record, target, options.timeoutMs),
			})
			started.push({ phase: target.phase, jobId })
		}
	} catch (error) {
		// A multi-phase call that hits the job limit must not leave unreturned
		// watches behind. The registry records the legitimate failure; this
		// cleanup only keeps the caller's view of its subscriptions exact.
		for (const watch of started) {
			try {
				options.registry.kill(watch.jobId, options.owner, 'phase subscription setup failed')
			} catch {
				// Best effort: the original registration error is the useful one.
			}
		}
		throw error
	}
	return started
}

function watchPhase(record: RunRecord, target: WatchTarget, timeoutMs: number): WatchJobHooks {
	const controller = new AbortController()
	return {
		cancel() {
			controller.abort()
		},
		done: watchUntil(record, target, timeoutMs, controller.signal),
	}
}

async function watchUntil(
	record: RunRecord,
	target: WatchTarget,
	timeoutMs: number,
	signal: AbortSignal,
): Promise<WatchJobOutcome> {
	const seconds = Math.ceil(timeoutMs / 1000)
	try {
		const state = await waitForPhase(record, target.wanted, timeoutMs, signal)
		if (signal.aborted) return { status: 'killed' }
		if (state.outcome === 'ready') {
			return {
				status: 'completed',
				result: `run ${record.runId} reached ${target.phase} (${stateFacts(record, state)}).`,
			}
		}
		if (state.outcome === 'running') {
			return {
				status: 'failed',
				detail: `timed out after ${seconds}s waiting for ${target.phase}`,
				result: `run ${record.runId} is still ${state.outcome} after ${seconds}s (${stateFacts(record, state)}).`,
			}
		}
		if (state.readiness.blocked !== undefined && !state.readiness.crashed) {
			return {
				status: 'failed',
				detail: `blocked before ${target.phase}: ${state.readiness.blocked}`,
				result: `run ${record.runId} was blocked before reaching ${target.phase}: ${state.readiness.blocked} (${stateFacts(record, state)}).`,
			}
		}
		const crashed = state.readiness.crashReport !== undefined
		const reason = crashed ? 'crashed' : state.outcome === 'failed' ? 'failed' : 'ended'
		return {
			status: 'failed',
			detail: `run ${reason} before ${target.phase}`,
			result: `run ${record.runId} ${reason} before reaching ${target.phase} (${stateFacts(record, state)}${crashed ? `, crash report ${state.readiness.crashReport}` : ''}).`,
		}
	} catch (error) {
		if (signal.aborted) return { status: 'killed' }
		return {
			status: 'failed',
			detail: `watch failed: ${error instanceof Error ? error.message : String(error)}`,
		}
	}
}

function stateFacts(record: RunRecord, state: RunState): string {
	const progress =
		record.kind === 'server' ? `serverReady=${state.readiness.serverReady}` : `phase=${state.readiness.phase ?? 'none'}`
	const facts = [progress, `outcome=${state.outcome}`, `alive=${state.run.alive ? 'yes' : 'no'}`]
	if (state.readiness.errorLines > 0) facts.push(`errors=${state.readiness.errorLines}`)
	if (state.readiness.lastError !== undefined) facts.push(`lastError=${JSON.stringify(state.readiness.lastError)}`)
	if (state.readiness.blocked !== undefined) facts.push(`blocked=${JSON.stringify(state.readiness.blocked)}`)
	return facts.join(', ')
}
