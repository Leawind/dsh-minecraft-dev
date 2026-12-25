/** A host or scope service, when the composition supplies one. */
export function serviceOf<T>(ctx: unknown, name: string): T | undefined {
	const get = (ctx as { get?: (name: string) => unknown } | undefined)?.get
	if (typeof get !== 'function') return undefined
	return get.call(ctx, name) as T | undefined
}
