/** A host or scope service, when the composition supplies one. */
export function serviceOf<T>(ctx: unknown, name: string): T | undefined {
	const get = (ctx as { get?: (name: string) => unknown } | undefined)?.get
	if (typeof get !== 'function') return undefined
	return get.call(ctx, name) as T | undefined
}

/**
 * The calling agent's effective working directory.
 *
 * The directory can move after the Session was created (`working_directory`),
 * so it is read from the live projection at call time rather than from the
 * Session's immutable project header or a value captured when the plugin loaded.
 */
export function workingDirectoryOf(ctx: unknown, agent: { readonly session: unknown } | undefined): string | undefined {
	if (agent === undefined) return undefined
	const service = serviceOf<{ get?: (session: unknown) => unknown }>(ctx, 'workingDirectory')
	const current = service?.get?.(agent.session)
	return typeof current === 'string' && current !== '' ? current : undefined
}
