/**
 * Where JDK vendors, IDE bundles, and toolchains actually install runtimes.
 * Pure function of the environment and platform.
 */

import os from 'node:os'
import path from 'node:path'

export function standardRoots(): string[] {
	const roots: string[] = []
	const home = os.homedir()
	if (process.platform === 'win32') {
		for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
			if (!base) continue
			for (const vendor of [
				'Java',
				'Eclipse Adoptium',
				'Eclipse Foundation',
				'Microsoft',
				'BellSoft',
				'Zulu',
				'Amazon Corretto',
				'Semeru',
				'JetBrains',
				'GraalVM',
			]) {
				roots.push(path.join(base, vendor))
			}
		}
		roots.push(path.join(home, 'AppData', 'Local', 'Programs', 'Eclipse Adoptium'))
	} else if (process.platform === 'darwin') {
		roots.push('/Library/Java/JavaVirtualMachines')
		roots.push(path.join(home, 'Library', 'Java', 'JavaVirtualMachines'))
	} else {
		roots.push('/usr/lib/jvm')
		roots.push('/usr/java')
		roots.push('/opt/java')
		roots.push(path.join(home, '.sdkman', 'candidates', 'java'))
	}
	roots.push(path.join(home, '.jdks'))
	roots.push(path.join(home, '.gradle', 'jdks'))
	return roots
}
