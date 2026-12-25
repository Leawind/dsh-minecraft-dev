// Client-half bundling: src/client/client.tsx -> client/client.js in the host's
// __ModuleLoader__ factory shape. react is host-seeded (external); the rest of
// the bundle is plain browser code. The built file is not committed: it is
// gitignored and produced by `prepack` or by a `link:` install's build step,
// since the host never builds it.
//
// `--watch` keeps a rebuild-on-save context running: with a booted host, the
// client-hmr transport picks up the rewritten client/client.js by stat and
// pushes it to connected browsers — no refresh, no restart.

import * as esbuild from 'esbuild'

const PKG_ID = 'dsh-minecraft-dev'
const watch = process.argv.includes('--watch')

const options: esbuild.BuildOptions = {
	entryPoints: ['src/client/client.tsx'],
	outfile: 'client/client.js',
	bundle: true,
	format: 'cjs',
	platform: 'browser',
	target: 'es2022',
	// Classic JSX transform: React.createElement, no react/jsx-runtime import.
	jsx: 'transform',
	jsxFactory: 'React.createElement',
	jsxFragment: 'React.Fragment',
	// esbuild would otherwise pick up the package tsconfig and switch JSX mode.
	tsconfigRaw: {
		compilerOptions: { jsx: 'react', jsxFactory: 'React.createElement', jsxFragmentFactory: 'React.Fragment' },
	},
	external: ['react', 'react-dom', '@deepseek-ai/*'],
	// The factory shim must live INSIDE the banner: esbuild's cjs output
	// references `module`/`exports`, which the host's module loader does not provide.
	banner: {
		js:
			`window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG_ID)}, factory: (require) => { 'use strict';` +
			`var module = { exports: {} }; var exports = module.exports;`,
	},
	footer: { js: 'return module.exports; } });' },
	logLevel: 'info',
}

if (watch) {
	const context = await esbuild.context(options)
	await context.watch()
	console.log('watching src/client — client/client.js rebuilds on save')
} else {
	await esbuild.build(options)
	console.log('client/client.js built')
}
