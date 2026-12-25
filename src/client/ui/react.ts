// The host seeds `react` into the client module table, so every module of this
// bundled client half reaches it through the loader's own require rather than
// carrying a second copy of the framework.

import type { ReactNode } from 'react'

export const React = require('react') as typeof import('react')

/** The slice of `react-dom` this client half uses: a dialog portals out of the composer seat. */
interface ReactDomModule {
	createPortal(children: ReactNode, container: Element): ReactNode
}

/** The host table carries `react-dom` too; the dialog is the only consumer. */
export const ReactDOM = require('react-dom') as ReactDomModule
