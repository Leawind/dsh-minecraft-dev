/** Join the class names a caller supplied, skipping the ones left out. */
export function cx(...names: Array<string | false | null | undefined>): string {
	return names.filter((name): name is string => typeof name === 'string' && name !== '').join(' ')
}
