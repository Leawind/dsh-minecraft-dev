/**
 * Talking to a dedicated server over RCON.
 *
 * A server is where a mod's world logic can be poked cheaply: `/list`, `/say`,
 * `/gametest runthis`, `/data get`. The protocol is Source RCON, small enough to
 * speak directly — a length-prefixed packet with an id, a type and a body.
 *
 * The framing lives in pure functions so a fake server can test it; the socket is
 * the thin part on top.
 */

import { createConnection, type Socket } from 'node:net'

/** Packet types the protocol defines. */
export const RCON_TYPE = {
	/** authentication response */
	responseValue: 0,
	/** command body */
	execCommand: 2,
	/** authentication request */
	authResponse: 3,
} as const

export type RconType = (typeof RCON_TYPE)[keyof typeof RCON_TYPE]

export interface RconPacket {
	/** correlates a response with its request; -1 marks an authentication failure */
	id: number
	type: number
	body: string
}

/**
 * Encode one packet.
 *
 * The body is UTF-8 and the packet ends with two null bytes, which is what the
 * server expects after the payload.
 */
export function encodePacket(packet: RconPacket): Buffer {
	const body = Buffer.from(packet.body, 'utf8')
	const length = 4 + 4 + body.length + 2
	const buffer = Buffer.alloc(length + 4)
	buffer.writeInt32LE(length, 0)
	buffer.writeInt32LE(packet.id, 4)
	buffer.writeInt32LE(packet.type, 8)
	body.copy(buffer, 12)
	buffer.writeUInt8(0, 12 + body.length)
	buffer.writeUInt8(0, 13 + body.length)
	return buffer
}

/**
 * Decode every complete packet in a buffer.
 *
 * A socket delivers whatever arrived, so a caller keeps the leftover bytes and
 * decodes again after the next chunk. A length that is impossible means the
 * stream is not RCON and the caller has to stop rather than guess.
 */
export function decodePackets(buffer: Buffer): { packets: RconPacket[]; rest: Buffer } {
	const packets: RconPacket[] = []
	let offset = 0
	while (buffer.length - offset >= 4) {
		const length = buffer.readInt32LE(offset)
		if (length < 10 || length > 8192) break
		if (buffer.length - offset - 4 < length) break
		const id = buffer.readInt32LE(offset + 4)
		const type = buffer.readInt32LE(offset + 8)
		const body = buffer.subarray(offset + 12, offset + 4 + length - 2).toString('utf8')
		packets.push({ id, type, body })
		offset += 4 + length
	}
	return { packets, rest: buffer.subarray(offset) }
}

/** One command's answer, and the whole transcript of what the server sent back. */
export interface RconResult {
	/** every response packet's body, in order */
	responses: string[]
}

/**
 * Open an RCON session, authenticate, run one command and close.
 *
 * One connection per command keeps this simple and stateless, which is what a
 * tool wants: a server that is slow to answer cannot leave a half-open session
 * behind.
 * @param options - host, port, password and the command to run.
 */
export async function rconCommand(options: {
	host?: string
	port: number
	password: string
	command: string
	timeoutMs?: number
}): Promise<RconResult> {
	const host = options.host ?? '127.0.0.1'
	const timeoutMs = options.timeoutMs ?? 10_000
	const socket = createConnection({ host, port: options.port })
	let pending: Buffer = Buffer.alloc(0)
	const responses: string[] = []

	return await new Promise<RconResult>((resolve, reject) => {
		// Authentication is answered with a response packet of its own, so the two
		// requests must not share an id.
		const authId = 1
		const commandId = 2
		let authenticated = false
		const timer = setTimeout(() => {
			socket.destroy()
			reject(new Error(`rcon to ${host}:${options.port} timed out after ${timeoutMs} ms`))
		}, timeoutMs)

		const finish = (error?: Error): void => {
			clearTimeout(timer)
			socket.destroy()
			if (error) reject(error)
			else resolve({ responses })
		}

		// The server answers authentication with a responseValue packet whose id is
		// either the one we sent or -1 for a wrong password, then answers the command
		// the same way. Ids are what separate the two.
		socket.on('data', (chunk) => {
			pending = Buffer.concat([pending, chunk])
			const decoded = decodePackets(pending)
			pending = decoded.rest
			for (const packet of decoded.packets) {
				const isAuthAnswer = packet.id === authId || packet.id === -1 || packet.type === RCON_TYPE.authResponse
				if (isAuthAnswer && !authenticated) {
					if (packet.id === -1) {
						finish(new Error('rcon authentication failed: wrong password'))
						return
					}
					authenticated = true
					socket.write(encodePacket({ id: commandId, type: RCON_TYPE.execCommand, body: options.command }))
					continue
				}
				if (packet.type === RCON_TYPE.responseValue && packet.id === commandId) {
					responses.push(packet.body)
					finish()
					return
				}
			}
		})
		socket.on('error', (error) => finish(error))
		socket.on('connect', () => {
			socket.write(encodePacket({ id: authId, type: RCON_TYPE.authResponse, body: options.password }))
		})
		socket.on('close', () => {
			if (!authenticated) finish(new Error('rcon connection closed before authentication'))
			else if (responses.length === 0) finish(new Error('rcon connection closed without an answer'))
		})
	})
}

/** How a server is told to accept RCON, and what password it was given. */
export interface RconSettings {
	enabled: boolean
	port: number
	password: string
}

/**
 * The `server.properties` lines an RCON session needs.
 *
 * Minecraft only reads this file at startup, so a server that was never told to
 * enable RCON cannot be reached afterwards — the settings have to be in place
 * before the world loads.
 * @param settings - what to set.
 */
export function rconProperties(settings: RconSettings): Record<string, string> {
	return {
		'enable-rcon': settings.enabled ? 'true' : 'false',
		'rcon.port': String(settings.port),
		'rcon.password': settings.password,
	}
}

/**
 * Rewrite a `server.properties` text with arbitrary key/value settings.
 *
 * Kept as a text rewrite rather than a parse and re-emit: the file is a plain
 * `key=value` list and the server writes comments and ordering we would lose.
 */
export function updateServerParameters(text: string, wanted: Record<string, string>): string {
	const lines = text.split(/\r?\n/)
	// A file that ends with a newline splits into a trailing empty entry; keeping it
	// would leave a blank line between the existing settings and the appended ones.
	while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
	const seen = new Set<string>()
	const out = lines.map((line) => {
		const match = /^([^#=\s]+)=(.*)$/.exec(line)
		if (match === null) return line
		const key = match[1] as string
		if (!(key in wanted)) return line
		seen.add(key)
		return `${key}=${wanted[key] as string}`
	})
	for (const key of Object.keys(wanted)) {
		if (!seen.has(key)) out.push(`${key}=${wanted[key] as string}`)
	}
	return out.length === 0 ? '' : `${out.join('\n')}\n`
}

/**
 * Rewrite a `server.properties` text with the RCON settings.
 *
 * Kept as a text rewrite rather than a parse and re-emit: the file is a plain
 * `key=value` list and the server writes comments and ordering we would lose.
 * @param text - the file's current contents, empty when it does not exist yet.
 * @param settings - what to set.
 */
export function updateServerProperties(text: string, settings: RconSettings): string {
	return updateServerParameters(text, rconProperties(settings))
}

/** A password a server can be given without anyone having to invent one. */
export function generateRconPassword(): string {
	// Deterministic shape, unpredictable value: 24 hex characters from the platform
	// CSPRNG, which is what a throwaway server password needs to be.
	const bytes = new Uint8Array(12)
	globalThis.crypto.getRandomValues(bytes)
	return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Write one RCON packet to a socket, for a caller that keeps its own connection. */
export function sendPacket(socket: Socket, packet: RconPacket): void {
	socket.write(encodePacket(packet))
}
