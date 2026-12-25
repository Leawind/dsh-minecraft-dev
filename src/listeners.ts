/**
 * Find the process listening on one loopback port.
 *
 * A development run can be identified by the JDWP port its game JVM listens on
 * without asking `jcmd` to enumerate every JVM on the machine. The output of
 * `netstat`, `ss`, and `lsof` is parsed here; the host-specific command calls
 * stay in `exec-service.ts`.
 */

/** The process listening on this port in `netstat -ano -p tcp` output. */
export function listeningPidFromNetstat(output: string, port: number): number | undefined {
	for (const line of output.split(/\r?\n/)) {
		const fields = line.trim().split(/\s+/)
		if (fields.length !== 5 || fields[0] !== 'TCP') continue
		if (endpointPort(fields[1]) !== port || endpointPort(fields[2]) !== 0) continue
		const pid = Number(fields[4])
		if (Number.isInteger(pid) && pid > 0) return pid
	}
	return undefined
}

/** The process listening on this port in `ss -ltnp` output. */
export function listeningPidFromSs(output: string, port: number): number | undefined {
	for (const line of output.split(/\r?\n/)) {
		const fields = line.trim().split(/\s+/)
		if (fields.length < 6 || fields[0] !== 'LISTEN') continue
		if (endpointPort(fields[3]) !== port) continue
		const pid = /\bpid=(\d+)\b/.exec(fields.slice(5).join(' '))?.[1]
		if (pid !== undefined) return Number(pid)
	}
	return undefined
}

/** The first PID reported by `lsof -t` (one PID per line). */
export function listeningPidFromLsof(output: string): number | undefined {
	for (const line of output.split(/\r?\n/)) {
		const pid = Number(line.trim())
		if (Number.isInteger(pid) && pid > 0) return pid
	}
	return undefined
}

/** The port at the end of an address:port endpoint. */
function endpointPort(endpoint: string): number | undefined {
	const index = endpoint.lastIndexOf(':')
	if (index < 0) return undefined
	const value = Number(endpoint.slice(index + 1))
	return Number.isInteger(value) && value >= 0 && value <= 65535 ? value : undefined
}
