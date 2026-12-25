/**
 * Client window labels. Minecraft writes its own title (including a version and
 * a world suffix); this plugin leaves that code alone and retitles the window on
 * Windows, which keeps the label independent of the loader and Minecraft version.
 */

import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import type { RunConfig } from './runs.ts'
import { dataDir, usesIsolatedDesktop } from './runs.ts'

const execFileAsync = promisify(execFile) as (
	file: string,
	args: readonly string[],
	options: { cwd?: string; timeout?: number; windowsHide?: boolean },
) => Promise<{ stdout: string; stderr: string }>

/** A window title's pieces: optional custom name, branch, configuration id. */
export interface WindowTitleParts {
	branch?: string
	configId: string
	custom?: string
}

function cleanPart(value: string | undefined): string {
	return (value ?? '')
		.replace(/[\r\n\t]+/g, ' ')
		.replace(/[\u0000-\u001f\u007f]/g, '')
		.trim()
}

/** Format one title as `[custom] branch configId`, omitting missing pieces. */
export function composeWindowTitle(parts: WindowTitleParts): string {
	const custom = cleanPart(parts.custom)
	const branch = cleanPart(parts.branch)
	const configId = cleanPart(parts.configId)
	const label = [branch, configId].filter((part) => part !== '').join(' ')
	return custom === '' ? label : `[${custom}] ${label}`
}

/** Whether this client configuration asks for a title at all. */
export function windowTitleEnabled(config: Pick<RunConfig, 'windowTitle'>): boolean {
	return config.windowTitle !== false
}

/** The name part of one title; an environment identity stands in when unset. */
export function windowTitleCustom(config: Pick<RunConfig, 'windowTitle'>, identity?: string): string | undefined {
	if (config.windowTitle === false) return undefined
	const custom = typeof config.windowTitle === 'string' ? cleanPart(config.windowTitle) : ''
	return custom === '' ? identity : custom
}

/** The branch of the checkout the workspace belongs to, if git can say. */
export async function branchNameOf(workspace: string): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync('git', ['-C', workspace, 'symbolic-ref', '--quiet', '--short', 'HEAD'], {
			timeout: 2_000,
			windowsHide: true,
		})
		return cleanPart(stdout) || undefined
	} catch {
		return undefined
	}
}

/**
 * The complete title for one client launch. Git is only consulted when the
 * title is wanted; a checkout without a branch still gets `[custom] configId`.
 */
export async function resolveWindowTitle(
	workspace: string,
	config: Pick<RunConfig, 'id' | 'windowTitle' | 'isolatedDesktop'>,
	identity?: string,
): Promise<string | undefined> {
	if (!windowTitleEnabled(config) || usesIsolatedDesktop(config)) return undefined
	const branch = await branchNameOf(workspace)
	const title = composeWindowTitle({ branch, configId: config.id, custom: windowTitleCustom(config, identity) })
	return title === '' ? undefined : title
}

/** The Windows script that keeps one game window labelled until its run ends. */
export const WINDOW_TITLE_SCRIPT = String.raw`
param([Parameter(Mandatory = $true)][string] $Spec)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshWindowTitle
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    private delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumProc callback, IntPtr param);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool SetWindowText(IntPtr hWnd, string text);

    public static IntPtr FindLargest(int processId)
    {
        IntPtr best = IntPtr.Zero;
        long bestArea = 0;
        EnumWindows(delegate (IntPtr hWnd, IntPtr param)
        {
            uint owner;
            GetWindowThreadProcessId(hWnd, out owner);
            if (owner != (uint)processId || !IsWindowVisible(hWnd)) return true;
            RECT rect;
            if (!GetWindowRect(hWnd, out rect)) return true;
            long area = (long)(rect.Right - rect.Left) * (rect.Bottom - rect.Top);
            if (area > bestArea) { bestArea = area; best = hWnd; }
            return true;
        }, IntPtr.Zero);
        return best;
    }

    public static string Read(IntPtr hWnd)
    {
        StringBuilder text = new StringBuilder(512);
        GetWindowText(hWnd, text, text.Capacity);
        return text.ToString();
    }

    public static bool Write(IntPtr hWnd, string title)
    {
        return SetWindowText(hWnd, title);
    }
}
'@

$info = Get-Content -LiteralPath $Spec -Raw -Encoding UTF8 | ConvertFrom-Json
$marker = [string] $info.marker
$title = [string] $info.title
$rootPid = [int] $info.rootPid
$gamePid = 0
try {
    while ($true) {
        if ($gamePid -eq 0) {
            $match = Get-CimInstance Win32_Process -Filter "Name = 'java.exe' OR Name = 'javaw.exe'" |
                Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($marker, [StringComparison]::Ordinal) -ge 0 } |
                Select-Object -First 1
            if ($null -ne $match) { $gamePid = [int] $match.ProcessId }
        }
        if ($gamePid -ne 0) {
            if ($null -eq (Get-Process -Id $gamePid -ErrorAction SilentlyContinue)) { break }
            $handle = [DshWindowTitle]::FindLargest($gamePid)
            if ($handle -ne [IntPtr]::Zero -and [DshWindowTitle]::Read($handle) -ne $title) {
                [void] [DshWindowTitle]::Write($handle, $title)
            }
        } elseif ($null -eq (Get-Process -Id $rootPid -ErrorAction SilentlyContinue)) {
            break
        }
        Start-Sleep -Milliseconds 400
    }
} finally {
    Remove-Item -LiteralPath $Spec -Force -ErrorAction SilentlyContinue
}
`

/** One retitling helper process: enough to identify its target window. */
export interface WindowTitleTarget {
	/** the process this plugin spawned; its game descendants carry the marker */
	rootPid: number
	/** a system property put on the game's JVM command line */
	marker: string
	title: string
}

/**
 * Start a Windows helper that finds the game JVM by its marker and keeps its
 * largest visible window labelled. The helper exits when the game does.
 */
export async function startWindowTitleWatcher(target: WindowTitleTarget): Promise<void> {
	if (process.platform !== 'win32' || target.title === '' || target.marker === '') return
	const dir = path.join(dataDir(), 'window-title')
	await mkdir(dir, { recursive: true })
	const script = path.join(dir, 'retitle.ps1')
	await writeFile(script, WINDOW_TITLE_SCRIPT, 'utf8')
	const spec = path.join(dir, `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.json`)
	await writeFile(spec, JSON.stringify({ rootPid: target.rootPid, marker: target.marker, title: target.title }), 'utf8')
	const child = spawn(
		'powershell.exe',
		['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Spec', spec],
		{ windowsHide: true, stdio: 'ignore' },
	)
	child.on('error', () => undefined)
	child.unref()
}
