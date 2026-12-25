/**
 * Capturing a running game window.
 *
 * A mod's rendering bug is invisible in a log, so `mc_run shot` has to produce a
 * picture. Node has no way to read another process's window, and a native addon
 * would have to be built per platform; on Windows the one thing that is always
 * there is Windows PowerShell, so the capture is a small reviewed script that the
 * plugin writes out and runs with a fixed argument list.
 *
 * Two backends, in order, because neither is always right:
 *
 * - `PrintWindow` with `PW_RENDERFULLCONTENT` asks the window to draw itself and
 *   works while the game is behind something else, but some OpenGL contexts draw
 *   nothing into the device context it hands out.
 * - `CopyFromScreen` reads the pixels actually on screen, after bringing the
 *   window to the front: always correct, but it needs the window visible.
 *
 * A capture that comes back a single flat colour is treated as a failure of the
 * first backend and retried with the second, which is the difference between a
 * white rectangle and a screenshot of a world.
 */

import { spawn } from 'node:child_process'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { dataDir } from './runs.ts'

/** Where a capture came from, which says how much to trust it. */
export type CaptureBackend = 'print-window' | 'screen'

/** The channel `mc_run shot` was asked for. */
export type ShotChannel = 'auto' | 'window' | 'print-window' | 'screen' | 'game'

/** A channel after `auto` is resolved. */
export type ResolvedShotChannel = 'window' | 'print-window' | 'screen' | 'game'

/**
 * Pick the channel a request means.
 *
 * In-game is the better picture when it can work: it is cross-platform and
 * captures the render target without window chrome. Auto uses it for a client
 * run and on platforms without a window backend; a Windows request that only
 * names an arbitrary pid keeps the window path. Forcing one host backend stays
 * an explicit request so the focus cost of the screen path is never hidden.
 */
export function chooseShotChannel(
	requested: ShotChannel,
	platform: NodeJS.Platform,
	clientRun: boolean,
): ResolvedShotChannel {
	if (requested !== 'auto') return requested
	if (platform !== 'win32') return 'game'
	return clientRun ? 'game' : 'window'
}

export interface CaptureResult {
	/** absolute path of the PNG */
	path: string
	backend: CaptureBackend
	width: number
	height: number
	/** the process that owns the captured window, which is the game, not Gradle */
	pid: number
}

/**
 * How a window is found and captured, as the script that is written out for each
 * call. Exported for the test that keeps the two backends and the process
 * discovery from quietly disappearing.
 */
export function captureScriptSource(): string {
	return SCRIPT
}

/** How a window is found and captured; a reviewable unit, so it is a string here. */
const SCRIPT = String.raw`
param(
    [Parameter(Mandatory = $true)][string] $OutPath,
    [Parameter(Mandatory = $true)][int] $ProcessId,
    [string] $Project = "",
    [ValidateSet('auto', 'print-window', 'screen')][string] $Mode = 'auto'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class DshCapture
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
    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr hWnd, IntPtr hdc, uint flags);
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int command);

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

    public static int[] Bounds(IntPtr hWnd)
    {
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return new int[] { 0, 0, 0, 0 };
        return new int[] { rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top };
    }

    public static bool CapturePrintWindow(IntPtr hWnd, IntPtr hdc)
    {
        // 2 = PW_RENDERFULLCONTENT, which is what makes a composited or OpenGL
        // window draw itself instead of returning a black rectangle.
        return PrintWindow(hWnd, hdc, 2);
    }

    public static void BringToFront(IntPtr hWnd)
    {
        ShowWindow(hWnd, 9);
        SetForegroundWindow(hWnd);
    }
}
'@

# The game is not always a child of the process that was named: a Gradle build
# hands the run to its daemon, so the tree below the wrapper stops at the Gradle
# client. A window is therefore looked for under the named process and its
# descendants, and — when a project path is given — in every process whose
# command line names that path.
$processes = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CommandLine
$projectForms = @($Project, $Project.Replace('\', '/'), $Project.Replace('/', '\'))
$projectForms = $projectForms | Where-Object { $_.Length -gt 0 } | Select-Object -Unique
$children = @{}
$candidates = New-Object System.Collections.Generic.HashSet[int]
foreach ($entry in $processes) {
    $parent = [int] $entry.ParentProcessId
    if (-not $children.ContainsKey($parent)) { $children[$parent] = @() }
    $children[$parent] += [int] $entry.ProcessId
    if ($Project -ne "" -and $entry.CommandLine -and ($projectForms | Where-Object { $entry.CommandLine.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })) {
        [void] $candidates.Add([int] $entry.ProcessId)
    }
}
$queue = New-Object System.Collections.Queue
$queue.Enqueue($ProcessId)
$visited = @{}
while ($queue.Count -gt 0) {
    $current = [int] $queue.Dequeue()
    if ($visited.ContainsKey($current)) { continue }
    $visited[$current] = $true
    [void] $candidates.Add($current)
    foreach ($child in $children[$current]) { $queue.Enqueue($child) }
}

$handle = [IntPtr]::Zero
$bestArea = 0
$windowProcess = 0
foreach ($candidatePid in $candidates) {
    $candidate = [DshCapture]::FindLargest($candidatePid)
    if ($candidate -eq [IntPtr]::Zero) { continue }
    $rect = [DshCapture]::Bounds($candidate)
    $area = $rect[2] * $rect[3]
    if ($area -gt $bestArea) { $bestArea = $area; $handle = $candidate; $windowProcess = $candidatePid }
}
if ($handle -eq [IntPtr]::Zero) {
    $what = "process $ProcessId or any process it started"
    if ($Project -ne "") { $what = "$what, or a process running $Project" }
    Write-Error "no visible window belongs to $what"
    exit 2
}
$bounds = [DshCapture]::Bounds($handle)
$width = $bounds[2]
$height = $bounds[3]
if ($width -lt 64 -or $height -lt 64) {
    Write-Error "window of process $windowProcess is $($width)x$($height), too small to be a game"
    exit 3
}
function Test-Blank([System.Drawing.Bitmap] $bitmap) {
    $samples = 400
    $stepX = [Math]::Max([int]($bitmap.Width / 20), 1)
    $stepY = [Math]::Max([int]($bitmap.Height / 20), 1)
    $first = $bitmap.GetPixel(0, 0).ToArgb()
    $seen = 0
    for ($x = 0; $x -lt $bitmap.Width; $x += $stepX) {
        for ($y = 0; $y -lt $bitmap.Height; $y += $stepY) {
            if ($bitmap.GetPixel($x, $y).ToArgb() -ne $first) { $seen++ }
            if ($seen -gt ($samples / 50)) { return $false }
        }
    }
    return $true
}

function Save-PrintWindow([string] $path) {
    $bitmap = New-Object System.Drawing.Bitmap $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $dc = $graphics.GetHdc()
    try {
        $drawn = [DshCapture]::CapturePrintWindow($handle, $dc)
    } finally {
        $graphics.ReleaseHdc($dc)
        $graphics.Dispose()
    }
    if (-not $drawn) { $bitmap.Dispose(); return $false }
    if (Test-Blank $bitmap) { $bitmap.Dispose(); return $false }
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    return $true
}

function Save-Screen([string] $path) {
    [DshCapture]::BringToFront($handle)
    Start-Sleep -Milliseconds 600
    $bitmap = New-Object System.Drawing.Bitmap $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.CopyFromScreen($bounds[0], $bounds[1], 0, 0, $bitmap.Size)
    $graphics.Dispose()
    if (Test-Blank $bitmap) { $bitmap.Dispose(); return $false }
    $bitmap.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $bitmap.Dispose()
    return $true
}

$backend = if ($Mode -eq 'screen') { 'screen' } else { 'print-window' }
$ok = $false
if ($Mode -ne 'screen') {
    $ok = Save-PrintWindow $OutPath
}
if (-not $ok -and $Mode -ne 'print-window') {
    $backend = 'screen'
    $ok = Save-Screen $OutPath
}
if (-not $ok) {
    Write-Error "process $ProcessId has a window but capture produced no picture (mode $Mode)"
    exit 4
}
Write-Output "ok $backend $($width)x$($height) pid $windowProcess"
`

/** Where the generated capture script lives. */
export function captureScriptPath(): string {
	return path.join(dataDir(), 'capture', 'window.ps1')
}

/**
 * Which process's window to capture.
 *
 * The process is the unit: a game started by a launcher this plugin knows nothing
 * about is captured by naming its pid, and a game started by a Gradle run by
 * naming the process the plugin spawned.
 */
export interface CaptureTarget {
	/** a process whose own window, or whose child's, is the game */
	pid: number
	/** a workspace path that also identifies the game's command line, for a run handed to a daemon */
	project?: string
}

/**
 * Capture the largest game window of a target, whatever launched it.
 *
 * The pid is the entry point: the window is looked for on it and on everything it
 * started. A Gradle run is not a child of the process this plugin spawns — the
 * build hands it to a daemon — so the project path, when a run is involved, is
 * what still identifies the game.
 * @param target - how to find the game.
 * @param outPath - absolute PNG path; its directory is created.
 * @param timeoutMs - how long to wait before giving up.
 * @param mode - `auto` tries PrintWindow then screen; forcing one skips the fallback.
 */
export async function captureWindow(
	target: CaptureTarget,
	outPath: string,
	timeoutMs = 30_000,
	mode: 'auto' | 'print-window' | 'screen' = 'auto',
): Promise<CaptureResult> {
	await mkdir(path.dirname(outPath), { recursive: true })
	const script = captureScriptPath()
	await mkdir(path.dirname(script), { recursive: true })
	await writeFile(script, SCRIPT, 'utf8')

	const output = await new Promise<string>((resolve, reject) => {
		const child = spawn(
			'powershell.exe',
			[
				'-NoProfile',
				'-NonInteractive',
				'-ExecutionPolicy',
				'Bypass',
				'-File',
				script,
				'-OutPath',
				outPath,
				'-ProcessId',
				String(target.pid),
				'-Project',
				target.project ?? '',
				'-Mode',
				mode,
			],
			{ windowsHide: true },
		)
		let stdout = ''
		let stderr = ''
		child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
		child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
		const timer = setTimeout(() => {
			child.kill()
			reject(new Error(`capture timed out after ${timeoutMs} ms`))
		}, timeoutMs)
		child.on('error', (error) => {
			clearTimeout(timer)
			reject(error)
		})
		child.on('exit', (code) => {
			clearTimeout(timer)
			if (code === 0) resolve(stdout)
			else reject(new Error(`capture failed (exit ${code ?? 'null'}): ${(stderr || stdout).trim()}`))
		})
	})

	const line = output.split(/\r?\n/).find((entry) => entry.startsWith('ok '))
	if (line === undefined) throw new Error(`capture produced no result: ${output.trim()}`)
	const [, backend, size, , windowPid] = line.split(' ')
	const [width, height] = (size ?? '').split('x').map(Number)
	// The file itself is the evidence; a script that claims success and wrote
	// nothing would otherwise be reported as a screenshot.
	const info = await stat(outPath).catch(() => undefined)
	if (info === undefined || info.size === 0) throw new Error(`capture wrote no file at ${outPath}`)
	return {
		path: outPath,
		backend: backend as CaptureBackend,
		width: width ?? 0,
		height: height ?? 0,
		pid: Number(windowPid ?? 0),
	}
}

/** Read a capture back, for a caller that wants the bytes rather than the path. */
export async function readCapture(outPath: string): Promise<Buffer> {
	return readFile(outPath)
}
