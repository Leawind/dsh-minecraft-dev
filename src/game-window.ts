/**
 * Live client window sizing: call the game window's own setter inside the
 * running JVM. Mapping generations name that setter differently, so the
 * snippet looks it up at runtime instead of compiling against one signature.
 * The setter changes the windowed size and leaves fullscreen; this is not a
 * raw native window call.
 */

import { execInGame } from './exec-service.ts'
import { isWindowDimension } from './runs.ts'

export interface ClientResizeRequest {
	workspace: string
	/** a game JVM named directly; otherwise discovery narrows by the client side */
	pid?: number
	/** the run's game JVM JDWP port, which names its process without discovery */
	jdwpPort?: number
	/** when no pid names a process, the client of this workspace is the only candidate */
	ownWorkspace?: boolean
	width: number
	height: number
	/** snippet deadline in seconds */
	timeoutSeconds?: number
	signal?: AbortSignal
}

export interface ClientResize {
	pid: number
	width: number
	height: number
	detail: string
}

/** The snippet that calls the game's window setter and reports which one it used. */
export function gameResizeSnippet(width: number, height: number): string {
	if (!isWindowDimension(width) || !isWindowDimension(height)) {
		throw new Error('window dimensions must be positive integers')
	}
	return SNIPPET.replaceAll('__WIDTH__', String(width)).replaceAll('__HEIGHT__', String(height))
}

const SNIPPET = String.raw`
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

Object client = ctx.game();
if (client == null) {
    throw new IllegalStateException("no client game instance is loaded in this JVM: run a client, or pass the client's pid");
}
Object window = null;
try {
    Method method = client.getClass().getMethod("getWindow");
    method.setAccessible(true);
    window = method.invoke(client);
} catch (ReflectiveOperationException | RuntimeException ignored) {
}
if (window == null) {
    throw new IllegalStateException("cannot read the game window from " + client.getClass().getName());
}
for (String name : new String[] {"setWindowed", "setWindowedSize"}) {
    Method method;
    try {
        method = window.getClass().getMethod(name, int.class, int.class);
    } catch (NoSuchMethodException missing) {
        continue;
    }
    try {
        method.setAccessible(true);
        method.invoke(window, __WIDTH__, __HEIGHT__);
        return "resized to __WIDTH__x__HEIGHT__ via " + name;
    } catch (InvocationTargetException error) {
        Throwable cause = error.getCause();
        if (cause instanceof Exception) throw (Exception) cause;
        if (cause instanceof Error) throw (Error) cause;
        throw error;
    } catch (ReflectiveOperationException error) {
        throw new IllegalStateException("window resize via " + name + " failed: " + error, error);
    }
}
throw new IllegalStateException("client window exposes no setWindowed/setWindowedSize method: " + window.getClass().getName());
`

/** Resize a running client window and report the method that accepted the size. */
export async function resizeClientWindow(request: ClientResizeRequest): Promise<ClientResize> {
	const outcome = await execInGame({
		workspace: request.workspace,
		target: {
			...(request.pid === undefined ? {} : { pid: request.pid }),
			...(request.pid === undefined && request.jdwpPort !== undefined ? { jdwpPort: request.jdwpPort } : {}),
			kind: 'client',
		},
		code: gameResizeSnippet(request.width, request.height),
		timeoutSeconds: request.timeoutSeconds ?? 30,
		thread: 'game',
		ownWorkspace: request.ownWorkspace === true,
		...(request.signal === undefined ? {} : { signal: request.signal }),
	})
	if (!outcome.ok) {
		const detail = outcome.result.trim()
		throw new Error(`client window resize failed at ${outcome.stage}${detail === '' ? '' : `: ${detail}`}`)
	}
	return {
		pid: outcome.attachedPid,
		width: request.width,
		height: request.height,
		detail: outcome.result.trim(),
	}
}
