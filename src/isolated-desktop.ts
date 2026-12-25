/**
 * Windows isolated desktops.
 *
 * A run started with `isolatedDesktop` lives on a freshly created desktop of
 * this session's window station. Its window is not shown on the user's desktop
 * and cannot steal focus; its OpenGL surface still renders, so the in-game
 * framebuffer screenshot (`mc_run shot` channel `game`) keeps working.
 *
 * Node has no way to put a child process on another desktop: CreateProcess
 * takes `lpDesktop` in STARTUPINFO. The wrapper is therefore a small static
 * PowerShell script whose C# helper creates the desktop, starts the configured
 * command there, inherits this host's stdio pipes, and stays alive until it
 * exits so the run record, log stream and process tree behave like a normal
 * launch. The two pure command-line helpers are exported for tests.
 */

import path from 'node:path'
import { cmdCommandLine, dataDir, type Launch } from './runs.ts'

/** Where the generated launcher script lives. */
export function desktopLauncherPath(): string {
	return path.join(dataDir(), 'desktop', 'launch.ps1')
}

/**
 * Quote one word for a Windows command line, following the C runtime rules
 * (backslashes are special only before a quote or the closing quote).
 */
export function quoteWindowsArgument(argument: string): string {
	if (argument === '') return '""'
	if (!/[\s"]/.test(argument)) return argument
	let result = '"'
	let backslashes = 0
	for (const character of argument) {
		if (character === '\\') {
			backslashes += 1
			continue
		}
		if (character === '"') {
			result += `${'\\'.repeat(backslashes * 2 + 1)}"`
			backslashes = 0
			continue
		}
		result += `${'\\'.repeat(backslashes)}${character}`
		backslashes = 0
	}
	return `${result}${'\\'.repeat(backslashes * 2)}"`
}

/** A direct executable plus its arguments as one CreateProcess command line. */
export function windowsCommandLine(file: string, args: readonly string[]): string {
	return [file, ...args].map(quoteWindowsArgument).join(' ')
}

/**
 * The CreateProcess command line for a launch. A batch wrapper cannot be
 * started directly, so it goes through cmd.exe exactly like a normal launch on
 * Windows; every other executable receives a normal argv command line.
 */
export function isolatedCommandLine(launch: Launch, comspec: string): string {
	if (/\.(bat|cmd)$/i.test(launch.file)) {
		return `${quoteWindowsArgument(comspec)} /d /s /c ${cmdCommandLine(launch)}`
	}
	return windowsCommandLine(launch.file, launch.args)
}

/** A desktop name unique to one run; the config id keeps it recognisable. */
export function isolatedDesktopName(configId: string, nonce: string): string {
	const safe = configId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 72)
	return `dsh-mc-${safe}-${nonce}`
}

/** The PowerShell wrapper, exported so tests keep its native entry points visible. */
export function desktopLauncherSource(): string {
	return LAUNCHER
}

const LAUNCHER = String.raw`
param(
    [Parameter(Mandatory = $true)][string] $Spec
)
$ErrorActionPreference = 'Stop'
$data = Get-Content -LiteralPath $Spec -Raw | ConvertFrom-Json
Remove-Item -LiteralPath $Spec -Force
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class DshDesktopLaunch
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess, hThread;
        public uint dwProcessId, dwThreadId;
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateDesktop(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode, int dwFlags, uint dwDesiredAccess, IntPtr lpsa);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr hObject);

    public static int Run(string desktop, string commandLine, string cwd)
    {
        // DESKTOP_ALL_ACCESS; the new desktop is created on the current window
        // station and stays inactive, so the user's desktop is not switched.
        IntPtr handle = CreateDesktop(desktop, IntPtr.Zero, IntPtr.Zero, 0, 0x000F01FF, IntPtr.Zero);
        if (handle == IntPtr.Zero)
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try
        {
            STARTUPINFO info = new STARTUPINFO();
            info.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            info.lpDesktop = desktop;
            info.dwFlags = 0x00000100; // STARTF_USESTDHANDLES
            info.hStdInput = GetStdHandle(-10);
            info.hStdOutput = GetStdHandle(-11);
            info.hStdError = GetStdHandle(-12);
            PROCESS_INFORMATION process;
            StringBuilder command = new StringBuilder(commandLine);
            // CREATE_NO_WINDOW keeps a console child from opening a window on
            // the user's desktop; its std handles still arrive through pipes.
            if (!CreateProcess(null, command, IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero, cwd, ref info, out process))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            WaitForSingleObject(process.hProcess, 0xFFFFFFFF);
            uint code;
            GetExitCodeProcess(process.hProcess, out code);
            CloseHandle(process.hThread);
            CloseHandle(process.hProcess);
            return unchecked((int) code);
        }
        finally
        {
            CloseDesktop(handle);
        }
    }
}
'@
try {
    $code = [DshDesktopLaunch]::Run([string]$data.desktop, [string]$data.commandLine, [string]$data.cwd)
    exit $code
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
`
