/**
 * In-game screenshots: the game's own framebuffer through `Screenshot.grab`.
 *
 * The host-side window capture needs a visible window and Windows; this
 * channel runs inside the game JVM through the exec channel and captures the
 * render target directly, so it works on every platform the game runs on and
 * never includes window chrome. The class and method names live only in the
 * snippet sent to the game: the agent stays plain JDK code, and the snippet
 * looks the version-dependent members up at runtime.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { execInGame } from './exec-service.ts'

/** How long to wait for the game's asynchronous screenshot write. */
const FILE_WAIT_MS = 15_000
const POLL_MS = 50

/** The backend name reported for this channel. */
export type GameCaptureBackend = 'screenshot-grab'

export interface InGameCaptureRequest {
	workspace: string
	/** a game JVM pid the plugin did not start; omit to discover the client of the workspace */
	pid?: number
	/** the run's game JVM JDWP port, which names its process without discovery */
	jdwpPort?: number
	/** when no pid names a process, the client of this workspace is the only candidate */
	ownWorkspace?: boolean
	outPath: string
	/** snippet deadline in seconds */
	timeoutSeconds: number
	signal?: AbortSignal
}

export interface InGameCapture {
	path: string
	backend: GameCaptureBackend
	pid: number
}

/** A fresh base name so a screenshot never collides with an earlier one or a user's file. */
export function shotName(): string {
	return `dsh-shot-${Date.now()}-${randomBytes(4).toString('hex')}`
}

/**
 * The snippet that invokes the game's screenshot API and returns the
 * screenshots directory. `Screenshot.grab` changed its render-target type
 * across versions, so the overload is matched reflectively instead of
 * compiled against one signature.
 */
export function gameShotSnippet(name: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid screenshot name "${name}"`)
	return SNIPPET.replace('__SHOT_NAME__', name)
}

const SNIPPET = String.raw`
import java.io.File;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.file.Path;
import java.util.function.Consumer;

Object client = ctx.game();
if (client == null) {
    throw new IllegalStateException("no client game instance is loaded in this JVM: run a client, or pass the client's pid");
}
Object directory = null;
try {
    Field field = client.getClass().getField("gameDirectory");
    field.setAccessible(true);
    directory = field.get(client);
} catch (ReflectiveOperationException | RuntimeException ignored) {
}
if (directory == null) {
    for (String methodName : new String[] {"gameDirectory", "getGameDirectory"}) {
        try {
            Method method = client.getClass().getMethod(methodName);
            method.setAccessible(true);
            Object found = method.invoke(client);
            if (found instanceof File || found instanceof Path) {
                directory = found;
                break;
            }
        } catch (ReflectiveOperationException | RuntimeException ignored) {
        }
    }
}
File gameDirectory;
if (directory instanceof File) {
    gameDirectory = (File) directory;
} else if (directory instanceof Path) {
    gameDirectory = ((Path) directory).toFile();
} else {
    throw new IllegalStateException("cannot read the game directory from " + client.getClass().getName());
}
Object renderTarget = null;
for (String methodName : new String[] {"getMainRenderTarget", "getFramebuffer", "getMainFramebuffer"}) {
    try {
        Method method = client.getClass().getMethod(methodName);
        method.setAccessible(true);
        Object found = method.invoke(client);
        if (found != null) {
            renderTarget = found;
            break;
        }
    } catch (ReflectiveOperationException | RuntimeException ignored) {
    }
}
if (renderTarget == null) {
    Object renderer = null;
    try {
        Field field = client.getClass().getField("gameRenderer");
        field.setAccessible(true);
        renderer = field.get(client);
    } catch (ReflectiveOperationException | RuntimeException ignored) {
    }
    if (renderer == null) {
        try {
            Method method = client.getClass().getMethod("gameRenderer");
            method.setAccessible(true);
            renderer = method.invoke(client);
        } catch (ReflectiveOperationException | RuntimeException ignored) {
        }
    }
    if (renderer != null) {
        for (String methodName : new String[] {"mainRenderTarget", "getMainRenderTarget", "getFramebuffer"}) {
            try {
                Method method = renderer.getClass().getMethod(methodName);
                method.setAccessible(true);
                Object found = method.invoke(renderer);
                if (found != null) {
                    renderTarget = found;
                    break;
                }
            } catch (ReflectiveOperationException | RuntimeException ignored) {
            }
        }
    }
}
if (renderTarget == null) {
    throw new IllegalStateException("cannot read the main render target from " + client.getClass().getName());
}
Class<?> screenshotClass = Class.forName("net.minecraft.client.Screenshot", false, client.getClass().getClassLoader());
Method grab = null;
Object directoryArgument = null;
for (Method method : screenshotClass.getMethods()) {
    if (!method.getName().equals("grab")) continue;
    Class<?>[] types = method.getParameterTypes();
    Object argument;
    if (types.length != 4 && types.length != 5) continue;
    if (types[0].isAssignableFrom(File.class)) {
        argument = gameDirectory;
    } else if (types[0].isAssignableFrom(Path.class)) {
        argument = gameDirectory.toPath();
    } else {
        continue;
    }
    if (!types[1].isAssignableFrom(String.class)) continue;
    if (!types[2].isInstance(renderTarget)) continue;
    if (types.length == 4) {
        if (!types[3].isAssignableFrom(Consumer.class)) continue;
    } else {
        if (types[3] != int.class && types[3] != Integer.class) continue;
        if (!types[4].isAssignableFrom(Consumer.class)) continue;
    }
    grab = method;
    directoryArgument = argument;
    break;
}
if (grab == null) {
    throw new IllegalStateException("net.minecraft.client.Screenshot has no grab(File, String, <render target>, [int], Consumer) overload");
}
Consumer<Object> onMessage = message -> {};
try {
    if (grab.getParameterCount() == 5) {
        grab.invoke(null, directoryArgument, "__SHOT_NAME__", renderTarget, 1, onMessage);
    } else {
        grab.invoke(null, directoryArgument, "__SHOT_NAME__", renderTarget, onMessage);
    }
} catch (InvocationTargetException error) {
    Throwable cause = error.getCause();
    if (cause instanceof Exception) throw (Exception) cause;
    if (cause instanceof Error) throw (Error) cause;
    throw error;
}
File screenshots = new File(gameDirectory, "screenshots");
screenshots.mkdirs();
return screenshots.getAbsolutePath();
`

/** Read the string value out of the agent's `java.lang.String: ...` description. */
export function describedString(result: string): string | undefined {
	const prefix = 'java.lang.String: '
	return result.startsWith(prefix) ? result.slice(prefix.length) : undefined
}

/** A complete PNG ends with the IEND chunk; a write still in progress does not. */
export function isCompletePng(data: Uint8Array): boolean {
	if (data.byteLength < 8) return false
	const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
	for (let index = 0; index < signature.length; index += 1) {
		if (data[index] !== signature[index]) return false
	}
	const tail = [0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]
	const start = data.byteLength - tail.length
	if (start < 8) return false
	for (let index = 0; index < tail.length; index += 1) {
		if (data[start + index] !== tail[index]) return false
	}
	return true
}

/**
 * Wait for the screenshot the game saved under `name` in its screenshots
 * directory. The game appends `.png` in some versions and writes the bare
 * name in others, so any complete PNG whose name starts with the requested
 * base name is accepted.
 */
export async function waitForGameShot(
	directory: string,
	name: string,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<string> {
	const deadline = Date.now() + timeoutMs
	let lastProblem = ''
	for (;;) {
		signal?.throwIfAborted()
		let entries: string[] = []
		try {
			entries = await readdir(directory)
		} catch (error) {
			lastProblem = error instanceof Error ? error.message : String(error)
		}
		for (const entry of entries) {
			if (!entry.startsWith(name)) continue
			const file = path.join(directory, entry)
			try {
				const data = await readFile(file)
				if (isCompletePng(data)) return file
				lastProblem = `${file} is not a complete PNG yet`
			} catch (error) {
				lastProblem = error instanceof Error ? error.message : String(error)
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`the game wrote no complete screenshot named ${name} in ${directory}${lastProblem === '' ? '' : ` (${lastProblem})`}`,
			)
		}
		await new Promise((resolve) => setTimeout(resolve, POLL_MS))
	}
}

/** Capture the client's framebuffer inside the game JVM and copy it to `outPath`. */
export async function captureInGame(request: InGameCaptureRequest): Promise<InGameCapture> {
	const name = shotName()
	const outcome = await execInGame({
		workspace: request.workspace,
		target: {
			...(request.pid === undefined ? {} : { pid: request.pid }),
			...(request.pid === undefined && request.jdwpPort !== undefined ? { jdwpPort: request.jdwpPort } : {}),
			kind: 'client',
		},
		code: gameShotSnippet(name),
		timeoutSeconds: request.timeoutSeconds,
		...(request.ownWorkspace === true ? { ownWorkspace: true } : {}),
		...(request.signal === undefined ? {} : { signal: request.signal }),
	})
	if (!outcome.ok) {
		const detail = outcome.result.trim()
		throw new Error(`in-game screenshot failed at ${outcome.stage}${detail === '' ? '' : `: ${detail}`}`)
	}
	const directory = describedString(outcome.result)
	if (directory === undefined) {
		throw new Error(`in-game screenshot returned an unexpected result: ${outcome.result.trim()}`)
	}
	const source = await waitForGameShot(directory, name, FILE_WAIT_MS, request.signal)
	const data = await readFile(source)
	await mkdir(path.dirname(request.outPath), { recursive: true })
	if (path.resolve(source) !== path.resolve(request.outPath)) await writeFile(request.outPath, data)
	return { path: request.outPath, backend: 'screenshot-grab', pid: outcome.attachedPid }
}
