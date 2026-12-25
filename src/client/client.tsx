// dsh-minecraft-dev Client half: a right-Sidebar page over the run configurations
// the plugin's own Host route exposes.
//
// The page is workspace-specific, so it lives beside the conversation it belongs
// to rather than in the global Settings; the Workspace comes from the Session the
// page is opened under, and nothing is typed here.
//
// The page is deliberately free of plugin data of its own: it reads and writes
// `POST api/minecraft-dev/runs` (document-relative, so a mounted deployment
// keeps working) and re-renders the list the Host answers. The route is the
// plugin's endpoint; Remote namespaces are generated inside the host's own
// build and cannot be contributed by a third-party package.
//
// Source is TSX; esbuild bundles it into client/client.js inside the host's
// `__ModuleLoader__` factory. `react` is an external resolved from the host's
// module table; every control is the plugin's own copy under ./ui, so the page
// keeps working when the host's client packages change.

import {
	Button,
	Input,
	Modal,
	SegmentedControl,
	StateDot,
	Switch,
	Tooltip,
	UI_CSS,
	IconArrowUpOutlineRegular,
	IconChevronDownOutlineRegular,
	IconEditOutlineRegular,
	IconFlatListOutlineRegular,
	IconFolderOutlineRegular,
	IconInfoOutlineRegular,
	IconMaximizeOutlineRegular,
	IconMinimizeOutlineRegular,
	IconPlayOutlineRegular,
	IconPlusOutlineRegular,
	IconRefreshOutlineRegular,
	IconStopFillRegular,
	IconTrashOutlineRegular,
} from './ui/index.ts'
import { storeTree, visibleStoreTreeRows, type StoreTreeRow } from '../store-tree.ts'
import type { WorkspaceGroupRoot } from '../workspace-group.ts'
import { parseAnsi, type AnsiColor, type AnsiStyle } from '../ansi.ts'

const React = require('react') as typeof import('react')

const NS = 'dsh-minecraft-dev'
const ROUTE = 'api/minecraft-dev/runs'
const PANEL_ID = 'dsh-minecraft-dev-runs'
/** localStorage prefix for the store this Session last looked at. */
const STORE_KEY = 'dsh-minecraft-dev:store'
const TAB_KIND = 'minecraft-dev-runs'
const LOG_LINES = 300
const POLL_MS = 2000

/** A namespace-bound translate function. */
type Translate = (key: string) => string

/** Result envelope the Host route answers with. */
type RouteReply = { ok: true; value: RouteValue } | { ok: false; error: string }

/** Everything one action may answer with. */
/** One place under the workspace that keeps run configurations. */
interface StoreRow {
	readonly workspace: string
	readonly title: string
	readonly count: number
	/** path relative to the Session's directory */
	readonly relative: string
	/** path inside the DSH Workspace group, or absolute when outside it */
	readonly groupRelative?: string
	/** the checkout was deleted; its live runs are still shown */
	readonly removed?: boolean
	readonly configs: ConfigView[]
	readonly environments?: EnvironmentView[]
}

interface RouteValue {
	configs?: ConfigView[]
	/** The directory the configs came from. */
	workspace?: string
	/** Every store below the Session's workspace, the root first. */
	stores?: StoreRow[]
	/** The DSH Workspace whose tree contains the Session. */
	workspaceRoot?: WorkspaceGroupRoot
	run?: RunView
	logs?: { runId: string; lines: string[]; alive: boolean; kind?: 'client' | 'server' }
	command?: { runId: string; command: string; responses: string[] }
}

/** One configuration as the Host projects it. */
interface ConfigView {
	id: string
	description?: string
	task?: string
	command?: string
	args: string[]
	env: Record<string, string>
	debug: boolean
	jdwpPort: number
	classes: string[]
	kind?: 'client' | 'server'
	isolatedDesktop: boolean
	/** false keeps Minecraft's own title; a string is the bracket name */
	windowTitle?: string | boolean
	windowWidth?: number
	windowHeight?: number
	/** fields the form does not edit, kept so a save does not drop them */
	carried?: Record<string, unknown>
	running: boolean
	/** Every run of this configuration, oldest first. */
	runs?: RunView[]
	runId?: string
	logPath?: string
	pid?: number
	/** no config file; only running instances are left */
	unavailable?: boolean
}

/** The page filter: running means at least one live instance. */
type RunFilter = 'all' | 'running' | 'idle'

interface RunView {
	runId: string
	configId: string
	pid: number
	alive: boolean
	logPath: string
	startedAt: string
	origin?: 'agent' | 'ui'
	jdwpPort?: number
	environmentId?: string
	identity?: string
}

/** One player identity and its newest client run in an environment. */
interface EnvironmentClientView {
	identity: string
	run?: RunView
}

/** A multiplayer environment as the Host projects it. */
interface EnvironmentView {
	id: string
	description?: string
	serverConfig?: string
	clientConfig?: string
	address?: string
	server?: RunView
	clients: EnvironmentClientView[]
}

/** The form's editable state; every field is a string until it is submitted. */
interface Draft {
	id: string
	/** The store this configuration lives in, even if the page selection changes. */
	workspace: string
	description: string
	kind: 'task' | 'command'
	task: string
	command: string
	args: string
	env: string
	debug: boolean
	jdwpPort: string
	classes: string
	isolatedDesktop: boolean
	windowTitle: boolean
	windowTitleName: string
	windowWidth: string
	windowHeight: string
	/** The id the edited configuration had on disk; null for a new one. */
	originalId: string | null
	/** settings this form has no control for, written back untouched */
	carried: Record<string, unknown>
}

/** The log panel's subject. */
interface LogSubject {
	title: string
	/** The latest run, or null before this configuration has ever run. */
	runId: string | null
	workspace: string
	kind: 'client' | 'server'
	lines: string[]
	alive: boolean
}

/** One Workspace as the Client projects it. */
interface WorkspaceRow {
	path: string
	title: string
	sessionIds: readonly string[]
}

/** The Workspace list, subscribed by the component that needs it. */
type UseWorkspaces = () => { items: readonly WorkspaceRow[] } | undefined

/** Props the right Sidebar hands a page it draws. */
interface PageProps {
	/** Framework-resolved id of the Session this page draws. */
	sessionId?: string
	/** Selector hook over the Client's Workspace snapshot. */
	useWorkspaces?: UseWorkspaces
}

/** The Client services this plugin reaches through its context. */
interface ClientContext {
	locale: {
		register(ns: string, dictionaries: { zh: Record<string, string>; en: Record<string, string> }): () => void
		bind(ns: string): Translate
		subscribe(listener: () => void): () => void
		getSnapshot(): { revision: number }
	}
	slots: {
		inject(slot: string, callback: () => () => void): unknown
		register(
			options: {
				name: string
				id?: string
				key?: string
				order?: number
				label?: () => string
				locale?: string
			},
			component: (props: never) => React.ReactNode,
		): () => void
	}
	/** The right Sidebar's tab-type registry, where this plugin's page lives. */
	sidebarRightTabs: {
		register(type: {
			id: string
			kind: string
			title: (address: string) => string
			guide?: ReadonlyArray<{
				id: string
				order: number
				title: () => string
				description?: () => string
				icon?: React.ComponentType<{ size?: number; className?: string }>
			}>
		}): () => void
	}
	/** Open, or bring forward, this plugin's page in the right Sidebar. */
	sidebarRight: { openTab(kind: string): void }
	effect(callback: () => unknown, label?: string): unknown
	on?(event: string, listener: (...args: unknown[]) => void): () => void
}

const DICT = {
	zh: {
		'page.title': '启动配置',
		'page.guide': '这个工作区的启动配置：启动、停止、看日志、编辑。',
		'page.summary': '{configs} 个配置 · {running} 个运行中',
		'environments.title': '联机环境',
		'environments.start': '启动服务端',
		'environments.stop': '停止环境',
		'environments.join': '加入',
		'environments.leave': '离开',
		'environments.rejoin': '再次加入',
		'environments.server': '服务端',
		'environments.noServer': '没有服务端',
		'environments.offline': '离线',
		'environments.online': '在线',
		'environments.identity': '玩家身份',
		'environments.identityPlaceholder': '填写身份名：相同名字是同一玩家',
		'environments.noPlayers': '还没有玩家加入',
		'page.loading': '正在读取配置…',
		'page.launcher': '启动配置',
		'page.noWorkspace': '这个会话还不属于任何工作区',
		'action.new': '新建',
		'action.refresh': '刷新',
		'action.start': '启动',
		'action.startAnother': '再启动一个实例',
		'action.stop': '停止',
		'action.logs': '日志',
		'action.edit': '编辑',
		'action.delete': '删除',
		'list.empty': '这个工作区还没有启动配置',
		'filter.label': '筛选启动配置',
		'filter.all': '全部',
		'filter.running': '运行中',
		'filter.idle': '未运行',
		'filter.empty': '没有符合条件的启动配置',
		'stores.removed': '已删除',
		'stores.tree': '配置所在的位置',
		'stores.outside': '工作区外',
		'stores.back': '回到工作区根目录',
		'action.save': '保存',
		'action.cancel': '取消',
		'action.close': '关闭',
		'editor.create': '新建启动配置',
		'editor.edit': '编辑启动配置',
		'editor.description': '描述',
		'editor.descriptionHint': '可选',
		'editor.idExists': '这个 ID 已被其他配置使用',
		'editor.section.config': '配置',
		'editor.section.run': '运行',
		'editor.section.debug': '调试',
		'editor.discard': '有还没保存的修改，切换会丢掉。继续吗？',
		'editor.id': 'ID（文件名）',
		'editor.kind': '类型',
		'editor.kind.task': 'Gradle 任务',
		'editor.kind.command': '命令',
		'editor.task': '任务',
		'editor.command': '命令行',
		'editor.args': '参数',
		'editor.argsHint': '每行一个',
		'editor.env': '环境变量',
		'editor.envHint': '每行一个 KEY=VALUE',
		'editor.debug': '注入 JDWP',
		'editor.debugHint': '只让类重定义生效；资源、数据包、注册与 Mixin 织入仍需重启。',
		'editor.port': '端口',
		'editor.classes': '类目录',
		'editor.classesHint': '相对工作区，每行一个',
		'editor.isolatedDesktop': '独立桌面',
		'editor.isolatedDesktopHint':
			'Windows：在单独的桌面启动，不遮挡当前桌面，窗口通道不可见；shot 自动选 game 通道。其他平台忽略。',
		'editor.windowTitle': '窗口标题',
		'editor.windowTitleHint':
			'仅客户端生效：显示为“[名称] 分支名 配置id”。联机客户端没填名称时使用玩家身份。Windows 由插件改写窗口标题；独立桌面不生效。',
		'editor.windowTitleName': '自定义名称',
		'editor.windowTitlePlaceholder': '可选；留空时只显示分支名和配置 id',
		'editor.windowSize': '窗口大小',
		'editor.windowSizeHint': '仅客户端：宽高都填或都留空；运行中可用 mc_run resize 调整窗口。',
		'editor.windowWidth': '窗口宽度（像素）',
		'editor.windowHeight': '窗口高度（像素）',
		'editor.windowWidthPlaceholder': '宽 (px)',
		'editor.windowHeightPlaceholder': '高 (px)',
		'delete.title': '删除启动配置',
		'delete.confirm': '将删除 {path}，此操作无法撤销。',
		'logs.empty': '没有输出',
		'logs.noRun': '还没有运行记录',
		'logs.running': '运行中',
		'logs.exited': '已退出',
		'logs.maximize': '最大化',
		'logs.restore': '还原',
		'runs.idle': '未运行',
		'runs.instances': '运行实例',
		'runs.origin.agent': 'Agent',
		'runs.origin.ui': '界面',
		'runs.origin.unknown': '未知',
		'runs.unavailable': '配置不可用，仅可查看运行中的实例',
		'runs.active': '运行中 ×{count}',
		'runs.stopPid': '停止 PID {pid}',
		'runs.viewPid': '查看 PID {pid} 的日志',
		'console.placeholder': '输入服务器命令，回车发送',
		'console.send': '发送',
		'console.error': '发送失败：{message}',
		'console.exited': '服务端已退出',
		'error.load': '读取失败：{message}',
		'error.write': '操作失败：{message}',
	},
	en: {
		'page.title': 'Run configurations',
		'page.guide': "This workspace's run configurations: start, stop, read the log, edit.",
		'page.summary': '{configs} configs · {running} running',
		'environments.title': 'Multiplayer environments',
		'environments.start': 'Start server',
		'environments.stop': 'Stop environment',
		'environments.join': 'Join',
		'environments.leave': 'Leave',
		'environments.rejoin': 'Join again',
		'environments.server': 'Server',
		'environments.noServer': 'No server',
		'environments.offline': 'Offline',
		'environments.online': 'Online',
		'environments.identity': 'Player identity',
		'environments.identityPlaceholder': 'Identity name: the same name is the same player',
		'environments.noPlayers': 'No players have joined yet',
		'page.loading': 'Loading configurations…',
		'page.launcher': 'Run configurations',
		'page.noWorkspace': 'This session does not belong to a workspace yet',
		'action.new': 'New',
		'action.refresh': 'Refresh',
		'action.start': 'Start',
		'action.startAnother': 'Start another instance',
		'action.stop': 'Stop',
		'action.logs': 'Log',
		'action.edit': 'Edit',
		'action.delete': 'Delete',
		'list.empty': 'This workspace has no run configurations yet',
		'filter.label': 'Filter run configurations',
		'filter.all': 'All',
		'filter.running': 'Running',
		'filter.idle': 'Idle',
		'filter.empty': 'No configurations match this filter',
		'stores.removed': 'Deleted',
		'stores.tree': 'Where the configurations live',
		'stores.outside': 'Outside the workspace',
		'stores.back': 'Back to the workspace root',
		'action.save': 'Save',
		'action.cancel': 'Cancel',
		'action.close': 'Close',
		'editor.create': 'New run configuration',
		'editor.edit': 'Edit run configuration',
		'editor.description': 'Description',
		'editor.descriptionHint': 'Optional',
		'editor.idExists': 'Another configuration already uses this ID',
		'editor.section.config': 'Configuration',
		'editor.section.run': 'Run',
		'editor.section.debug': 'Debug',
		'editor.discard': 'This configuration has unsaved changes. Switch anyway?',
		'editor.id': 'ID (file name)',
		'editor.kind': 'Kind',
		'editor.kind.task': 'Gradle task',
		'editor.kind.command': 'Command',
		'editor.task': 'Task',
		'editor.command': 'Command line',
		'editor.args': 'Arguments',
		'editor.argsHint': 'One per line',
		'editor.env': 'Environment',
		'editor.envHint': 'One KEY=VALUE per line',
		'editor.debug': 'Attach JDWP',
		'editor.debugHint':
			'Class redefinition only; resources, data packs, registration and Mixin weaving still need a restart.',
		'editor.port': 'Port',
		'editor.classes': 'Class directories',
		'editor.classesHint': 'Relative to the workspace, one per line',
		'editor.isolatedDesktop': 'Isolated desktop',
		'editor.isolatedDesktopHint':
			'Windows: runs on a separate desktop so it does not cover the current one; window capture cannot see it, while shot picks the game channel automatically. Ignored on other platforms.',
		'editor.windowTitle': 'Window title',
		'editor.windowTitleHint':
			'Clients only. The title is "[name] branch configId"; an environment client without a name uses its player identity. Windows retitles the window; isolated desktops are not supported.',
		'editor.windowTitleName': 'Custom name',
		'editor.windowTitlePlaceholder': 'Optional; leave blank for just branch and config id',
		'editor.windowSize': 'Window size',
		'editor.windowSizeHint':
			'Clients only: set both dimensions or leave both blank. Use mc_run resize to change a running window.',
		'editor.windowWidth': 'Window width in pixels',
		'editor.windowHeight': 'Window height in pixels',
		'editor.windowWidthPlaceholder': 'Width (px)',
		'editor.windowHeightPlaceholder': 'Height (px)',
		'delete.title': 'Delete run configuration',
		'delete.confirm': 'This deletes {path} and cannot be undone.',
		'logs.empty': 'No output',
		'logs.noRun': 'No runs yet',
		'logs.running': 'Running',
		'logs.exited': 'Exited',
		'logs.maximize': 'Maximize',
		'logs.restore': 'Restore',
		'runs.idle': 'Idle',
		'runs.instances': 'Runs',
		'runs.origin.agent': 'Agent',
		'runs.origin.ui': 'UI',
		'runs.origin.unknown': 'Unknown',
		'runs.unavailable': 'Configuration unavailable; only running instances can be viewed',
		'runs.active': '{count} running',
		'runs.stopPid': 'Stop PID {pid}',
		'runs.viewPid': 'View logs for PID {pid}',
		'console.placeholder': 'Enter a server command and press Enter',
		'console.send': 'Send',
		'console.error': 'Command failed: {message}',
		'console.exited': 'Server exited',
		'error.load': 'Could not read: {message}',
		'error.write': 'Action failed: {message}',
	},
}

const PAGE_CSS = `
.mcd-page-host { display: flex; flex: 1 1 auto; flex-direction: column; width: 100%; min-width: 0; min-height: 0; }
.mcd-page { box-sizing: border-box; display: flex; flex: 1 1 auto; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; color: var(--dsw-alias-label-primary); }
.mcd-page-head { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 12px 8px; }
.mcd-filter-bar { flex: 0 0 auto; display: flex; align-items: center; padding: 0 12px 8px; }
.mcd-heading { display: flex; flex-direction: column; justify-content: center; min-width: 0; }
.mcd-heading-summary { font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.mcd-head-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 4px; }
.mcd-page-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding: 0 8px 12px; }
.mcd-icon { flex: 0 0 auto; width: 28px; padding: 0; }
.mcd-error { margin: 0 4px; padding: 8px 10px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.mcd-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 42px 16px; text-align: center; font-size: 12.5px; line-height: 1.5; color: var(--dsw-alias-label-tertiary); }
.mcd-empty-icon { display: inline-flex; color: var(--dsw-alias-label-dimmed); }
.mcd-tree { display: flex; flex-direction: column; gap: 1px; }
.mcd-tree-row, .mcd-tree-node { box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; height: 28px; padding-right: 6px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 12.5px; line-height: 28px; text-align: left; }
.mcd-tree-row { color: var(--dsw-alias-label-secondary); }
.mcd-tree-branch { cursor: pointer; }
.mcd-tree-row.is-root { color: var(--dsw-alias-label-primary); }
.mcd-tree-row.is-root .mcd-tree-label { font-weight: 600; }
.mcd-tree-node { cursor: pointer; }
.mcd-tree-node.is-active .mcd-tree-icon { color: var(--dsw-alias-brand-primary); }
.mcd-tree-twist { display: inline-flex; flex: 0 0 12px; width: 12px; color: var(--dsw-alias-label-tertiary); transition: transform 120ms ease; }
.mcd-tree-twist.is-collapsed { transform: rotate(-90deg); }
.mcd-tree-icon { flex: 0 0 auto; display: inline-flex; color: var(--dsw-alias-label-tertiary); }
.mcd-tree-label { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.mcd-tree-removed { flex: 0 0 auto; color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 16px; white-space: nowrap; }
.mcd-tree-detail { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary); font-size: 11px; }
.mcd-tree-count { flex: 0 0 auto; min-width: 14px; text-align: right; color: var(--dsw-alias-label-tertiary); font-size: 11px; font-variant-numeric: tabular-nums; }
.mcd-tree-configs { display: flex; flex-direction: column; gap: 2px; padding: 2px 4px 8px 8px; border-left: 1px solid var(--dsw-alias-border-l1); }
.mcd-config { display: flex; align-items: center; gap: 4px; min-height: 48px; padding: 4px; border-radius: var(--dsw-radius-md); }
@media (hover: hover) { .mcd-config:hover { background: var(--dsw-alias-interactive-bg-hover); } }
.mcd-config-start { flex: 0 0 auto; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--dsw-radius-sm); }
.mcd-config-open { flex: 1 1 auto; min-width: 0; min-height: 40px; display: flex; flex-direction: column; align-items: stretch; justify-content: center; gap: 1px; padding: 1px 2px; border: 0; border-radius: var(--dsw-radius-sm); background: none; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.mcd-config-open:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.mcd-config-head { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mcd-config-id { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12.5px; line-height: 18px; font-weight: 600; }
.mcd-config-status { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 4px; font-size: 10.5px; line-height: 14px; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.mcd-config-status.is-running { color: var(--dsw-alias-label-secondary); }
.mcd-config-meta { display: flex; align-items: center; gap: 5px; min-width: 0; overflow: hidden; white-space: nowrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.mcd-config-desc { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.mcd-config-sep { flex: 0 0 auto; color: var(--dsw-alias-label-dimmed); }
.mcd-config-what { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 10.5px; }
.mcd-config-debug { flex: 0 0 auto; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 10.5px; }
.mcd-config-actions { flex: 0 0 auto; display: flex; align-items: center; }
.mcd-config-actions .mcd-icon { width: 24px; height: 24px; padding: 0; color: var(--dsw-alias-label-secondary); }
/* Only these config controls take a hover surface; the page and dialog chrome stay flat. */
@media (hover: hover) {
	.mcd-config-start:hover:not(:disabled),
	.mcd-config-actions .mcd-icon:not(.mcd-danger):hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
	.mcd-config-actions .mcd-icon:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
}
.mcd-danger:not(:disabled) { --mcd-ui-button-outline-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
@media (hover: hover) { .mcd-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); } }
.mcd-inline { display: flex; align-items: center; gap: 8px; min-height: 32px; }
.mcd-port { width: 88px; flex: 0 0 auto; }
.mcd-hint { display: inline-flex; align-items: center; color: var(--dsw-alias-label-tertiary); cursor: help; }
.mcd-textarea { box-sizing: border-box; width: 100%; min-height: 64px; resize: vertical; padding: 7px 9px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12px; line-height: 1.5; outline: none; }
.mcd-textarea:focus { border-color: var(--dsw-alias-state-business-primary); }
.mcd-textarea-nowrap { white-space: pre; overflow-x: auto; overflow-y: hidden; }
.mcd-log-header-actions { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-width: 0; margin-left: auto; }
.mcd-log-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.mcd-log-status .mcd-icon, .mcd-log-maximize { width: 24px; height: 24px; padding: 0; }
.mcd-log { flex: 1 1 auto; min-height: 0; margin: 0; overflow: auto; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12px; line-height: 1.5; tab-size: 4; white-space: pre; }
.mcd-log-empty { color: var(--dsw-alias-label-tertiary); }
.mcd-confirm-title { margin: 0 0 6px; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.mcd-confirm-text { margin: 0; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
`

/** Editor and log dialogs: IDE-like panes, with the list or run rail staying visible. */
const EDITOR_CSS = `
.mcd-ui-modal.mcd-editor { width: min(760px, 100%); height: min(680px, 100%); padding: 0; gap: 0; }
.mcd-editor .mcd-ui-modal-content { flex: 1 1 auto; min-height: 0; overflow: hidden; }
.mcd-editor .mcd-ui-modal-header { flex: 0 0 auto; padding: 10px 10px 10px 18px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.mcd-editor .mcd-ui-modal-title { font-size: 14px; line-height: 20px; font-weight: 600; }
.mcd-editor .mcd-ui-modal-body { flex: 1 1 auto; display: flex; flex-direction: row; min-height: 0; margin-top: 0; padding: 0; overflow: hidden; }
.mcd-editor .mcd-ui-modal-footer { flex: 0 0 auto; gap: 8px; padding: 10px 18px; border-top: 1px solid var(--dsw-alias-border-l1); }
.mcd-editor-main { flex: 1 1 auto; min-width: 0; min-height: 0; overflow-y: auto; padding: 12px 20px 18px; }
.mcd-editor-file { margin: 0 0 2px; padding: 0 0 8px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.mcd-section { padding: 12px 0; }
.mcd-section + .mcd-section { border-top: 1px solid var(--dsw-alias-border-l1); }
.mcd-section-title { margin: 0 0 6px; font-size: 11px; line-height: 16px; font-weight: 600; letter-spacing: 0.04em; color: var(--dsw-alias-label-tertiary); }
.mcd-field { display: grid; grid-template-columns: 108px minmax(0, 1fr); align-items: start; gap: 6px 14px; padding: 3px 0; }
.mcd-field > .mcd-ui-input { width: 100%; }
.mcd-field-short { max-width: 260px; }
.mcd-field > .mcd-ui-segments { max-width: 300px; }
.mcd-field-mono .mcd-ui-input-field { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12.5px; }
.mcd-field-label { padding-top: 7px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.mcd-editor-main .mcd-error { margin: 4px 0 0; }
.mcd-ui-modal.mcd-logs { width: min(820px, 100%); height: min(560px, 100%); max-height: 100%; gap: 0; padding: 0; }
.mcd-ui-modal.mcd-logs.is-maximized { width: 100%; height: 100%; }
.mcd-logs .mcd-ui-modal-content { flex: 1 1 auto; min-height: 0; overflow: hidden; }
.mcd-logs .mcd-ui-modal-header { flex: 0 0 auto; gap: 10px; padding: 9px 10px 9px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.mcd-logs .mcd-ui-modal-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12.5px; line-height: 20px; font-weight: 600; }
.mcd-logs .mcd-ui-modal-body { flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; margin-top: 0; padding: 0; overflow: hidden; }
.mcd-log-instances-bar { flex: 0 0 auto; display: flex; align-items: center; gap: 8px; min-height: 40px; padding: 4px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.mcd-log-instances-title { flex: 0 0 auto; display: inline-flex; align-items: center; gap: 6px; padding: 0 2px; font-size: 11px; line-height: 16px; font-weight: 600; letter-spacing: 0.04em; color: var(--dsw-alias-label-tertiary); white-space: nowrap; }
.mcd-log-instances-count { font-weight: 400; font-variant-numeric: tabular-nums; }
.mcd-log-instances { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; gap: 4px; padding: 0 2px 0 0; overflow-x: auto; }
.mcd-log-instance { flex: 0 0 auto; display: flex; align-items: center; gap: 2px; max-width: 300px; border-radius: var(--dsw-radius-sm); }
.mcd-log-instance.is-selected { background: var(--dsw-alias-interactive-bg-hover); }
.mcd-log-instance-tab { flex: 1 1 auto; min-width: 0; height: 30px; display: flex; align-items: center; gap: 6px; padding: 0 4px 0 6px; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11.5px; line-height: 16px; text-align: left; cursor: pointer; }
.mcd-log-instance.is-selected .mcd-log-instance-tab { color: var(--dsw-alias-label-primary); }
.mcd-log-instance-time { flex: 0 0 auto; font-variant-numeric: tabular-nums; }
.mcd-log-instance-meta { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-tertiary); font-size: 10.5px; }
.mcd-log-instance-stop { flex: 0 0 auto; width: 24px; height: 24px; padding: 0; margin-right: 2px; color: var(--dsw-alias-label-secondary); }
.mcd-run-origin { flex: 0 0 auto; padding: 0 5px; border: 0.5px solid var(--dsw-alias-border-l3); border-radius: 999px; color: var(--dsw-alias-label-tertiary); font-size: 10px; line-height: 16px; white-space: nowrap; }
.mcd-log-main { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.mcd-logs .mcd-log { flex: 1 1 auto; min-height: 0; border: 0; border-radius: 0; background: transparent; padding: 12px 16px; }
.mcd-log-main .mcd-console { padding: 8px 14px 10px; }
.mcd-console { display: flex; flex-direction: column; gap: 6px; padding: 8px 12px 10px; border-top: 1px solid var(--dsw-alias-border-l1); }
.mcd-console-line { display: flex; align-items: center; gap: 8px; }
.mcd-console-prompt { flex: 0 0 auto; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.mcd-console-field { flex: 1 1 auto; min-width: 0; height: 30px; background: transparent; }
.mcd-console-field .mcd-ui-input-field { font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Consolas, monospace); font-size: 12px; }
.mcd-console-error { font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
`

/** Multiplayer environment cards, above the configuration tree. */
const ENV_CSS = `
.mcd-env-section { display: flex; flex-direction: column; gap: 6px; padding: 0 2px; }
.mcd-env-section-title { padding: 0 4px; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.mcd-env-card { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.mcd-env-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mcd-env-title { display: flex; align-items: baseline; flex: 1 1 auto; min-width: 0; gap: 6px; flex-wrap: wrap; }
.mcd-env-id { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.mcd-env-store { font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.mcd-env-address { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.mcd-env-desc { margin: -2px 0 0; font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.mcd-env-actions { display: flex; align-items: center; flex: 0 0 auto; gap: 2px; }
.mcd-env-members { display: flex; flex-direction: column; gap: 1px; }
.mcd-env-member { display: flex; align-items: center; gap: 6px; min-height: 24px; min-width: 0; }
.mcd-env-member-name { flex: 0 0 auto; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--dsw-alias-label-primary); }
.mcd-env-member-name.is-server { color: var(--dsw-alias-label-secondary); }
.mcd-env-member-detail { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10.5px; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }
.mcd-env-member-action { flex: 0 0 auto; margin-left: auto; }
.mcd-env-empty { font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-label-tertiary); }
.mcd-env-join { display: flex; align-items: center; gap: 4px; }
.mcd-env-join .mcd-ui-input { flex: 1 1 auto; min-width: 0; }
.mcd-env-join .mcd-ui-button { flex: 0 0 auto; }
`

/** Page layout plus the controls' own styles, injected together. */
const CSS = `${UI_CSS}
${PAGE_CSS}
${ENV_CSS}
${EDITOR_CSS}`

/** What kind of process a configuration runs, including views from an older Host. */
function configKind(config: ConfigView): 'client' | 'server' {
	if (config.kind === 'client' || config.kind === 'server') return config.kind
	if (config.carried?.['kind'] === 'client' || config.carried?.['kind'] === 'server') return config.carried['kind']
	return /\bserver\b/i.test(config.task ?? config.command ?? '') ? 'server' : 'client'
}

/** All runs of a configuration; an older Host only reports its latest one. */
function runsOfConfig(config: ConfigView): RunView[] {
	if (Array.isArray(config.runs)) return config.runs
	if (config.runId === undefined) return []
	return [
		{
			runId: config.runId,
			configId: config.id,
			pid: config.pid ?? 0,
			alive: config.running,
			logPath: config.logPath ?? '',
			startedAt: '',
		},
	]
}

function matchesRunFilter(config: ConfigView, filter: RunFilter): boolean {
	if (filter === 'all') return true
	return runsOfConfig(config).some((run) => run.alive) === (filter === 'running')
}

/** Who started this instance; legacy records have no origin. */
function originLabel(origin: RunView['origin'], t: Translate): string {
	if (origin === 'agent') return t('runs.origin.agent')
	if (origin === 'ui') return t('runs.origin.ui')
	return t('runs.origin.unknown')
}

/** Local clock time of a run's start, for the run selector. */
function clockOf(startedAt: string): string {
	const date = new Date(startedAt)
	return Number.isNaN(date.getTime())
		? ''
		: date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/** The workspace-relative file of one configuration, for the dialogs. */
function configPath(id: string): string {
	return `.dsh/minecraft-dev/runs/${id.trim() === '' ? '<id>' : id.trim()}.json`
}

/** Fill `{name}` placeholders in a translated template. */
function format(template: string, values: Record<string, string | number>): string {
	return template.replace(/\{(\w+)\}/g, (match, key: string) => (key in values ? String(values[key]) : match))
}

/** Call the Host route and unwrap its envelope. */
async function call(body: Record<string, unknown>): Promise<RouteValue> {
	const response = await fetch(ROUTE, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
	if (!response.ok) throw new Error(`HTTP ${response.status}`)
	const reply = (await response.json()) as RouteReply
	if (!reply.ok) throw new Error(reply.error)
	return reply.value
}

/** Lines of a textarea, dropping blanks and surrounding space. */
function splitLines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== '')
}

/** `KEY=VALUE` lines into the environment object; a line without `=` sets nothing. */
function parseEnv(text: string): Record<string, string> {
	const env: Record<string, string> = {}
	for (const line of splitLines(text)) {
		const at = line.indexOf('=')
		if (at <= 0) continue
		env[line.slice(0, at).trim()] = line.slice(at + 1).trim()
	}
	return env
}

function envText(env: Record<string, string>): string {
	return Object.entries(env)
		.map(([key, value]) => `${key}=${value}`)
		.join('\n')
}

function emptyDraft(workspace: string): Draft {
	return {
		id: '',
		workspace,
		description: '',
		kind: 'task',
		task: '',
		command: '',
		args: '',
		env: '',
		debug: false,
		jdwpPort: '5005',
		classes: '',
		isolatedDesktop: false,
		windowTitle: true,
		windowTitleName: '',
		windowWidth: '',
		windowHeight: '',
		originalId: null,
		carried: {},
	}
}

function draftOf(config: ConfigView, workspace: string): Draft {
	return {
		id: config.id,
		workspace,
		description: config.description ?? '',
		kind: config.command === undefined ? 'task' : 'command',
		task: config.task ?? '',
		command: config.command ?? '',
		args: config.args.join('\n'),
		env: envText(config.env),
		debug: config.debug,
		jdwpPort: String(config.jdwpPort),
		classes: config.classes.join('\n'),
		isolatedDesktop: config.isolatedDesktop,
		windowTitle: config.windowTitle !== false,
		windowTitleName: typeof config.windowTitle === 'string' ? config.windowTitle : '',
		windowWidth: config.windowWidth === undefined ? '' : String(config.windowWidth),
		windowHeight: config.windowHeight === undefined ? '' : String(config.windowHeight),
		originalId: config.id,
		carried: config.carried ?? {},
	}
}

/** The configuration body the route stores. */
function draftConfig(draft: Draft): Record<string, unknown> {
	const task = draft.kind === 'task' ? draft.task.trim() : ''
	const command = draft.kind === 'command' ? draft.command.trim() : ''
	const args = splitLines(draft.args)
	const env = parseEnv(draft.env)
	const classes = splitLines(draft.classes)
	const port = Number(draft.jdwpPort)
	return {
		// Whatever the form cannot edit first, so this save cannot erase it.
		...draft.carried,
		id: draft.id.trim(),
		...(draft.description.trim() === '' ? {} : { description: draft.description.trim() }),
		...(task === '' ? {} : { task }),
		...(command === '' ? {} : { command }),
		...(args.length === 0 ? {} : { args }),
		...(Object.keys(env).length === 0 ? {} : { env }),
		...(draft.debug ? { debug: true } : {}),
		jdwpPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : 5005,
		...(draft.isolatedDesktop ? { isolatedDesktop: true } : {}),
		...(draft.windowTitle
			? draft.windowTitleName.trim() === ''
				? {}
				: { windowTitle: draft.windowTitleName.trim() }
			: { windowTitle: false }),
		...(draft.windowWidth.trim() === '' ? {} : { windowWidth: Number(draft.windowWidth) }),
		...(draft.windowHeight.trim() === '' ? {} : { windowHeight: Number(draft.windowHeight) }),
		...(classes.length === 0 ? {} : { classes }),
	}
}

function useTranslate(ctx: ClientContext): Translate {
	const subscribe = React.useCallback((onChange: () => void) => ctx.locale.subscribe(onChange), [ctx])
	const getSnapshot = React.useCallback(() => ctx.locale.getSnapshot(), [ctx])
	const snapshot = React.useSyncExternalStore(subscribe, getSnapshot)
	return React.useMemo(() => ctx.locale.bind(NS), [ctx, snapshot])
}

/** The launcher's props: the Session the button was rendered for. */
interface PageProps {
	sessionId?: string
}

// Set by apply before the page slot can render the page.
let ctx!: ClientContext

/** Where this Session last looked; storage may be unavailable, so both sides are guarded. */
function readSavedStore(sessionId: string): string | null {
	try {
		return window.localStorage.getItem(`${STORE_KEY}:${sessionId}`)
	} catch {
		return null
	}
}

function writeSavedStore(sessionId: string, workspace: string | null): void {
	try {
		if (workspace === null) window.localStorage.removeItem(`${STORE_KEY}:${sessionId}`)
		else window.localStorage.setItem(`${STORE_KEY}:${sessionId}`, workspace)
	} catch {
		// A browser that refuses storage just forgets the choice; the picker shows again.
	}
}

/** The page: this Session's workspace run configurations. */
/**
 * DSH can show several right-sidebar panes at once, and each may mount this
 * page. Every claim lives in its page, so only the newest portaled log dialog
 * stays on screen; closing the other pages' state also clears their portals.
 */
const logClaims = new Map<object, () => void>()

function claimLogModal(owner: object, close: () => void): void {
	for (const [claimed, dismiss] of [...logClaims]) {
		if (claimed === owner) continue
		logClaims.delete(claimed)
		dismiss()
	}
	logClaims.set(owner, close)
}

function releaseLogModal(owner: object): void {
	logClaims.delete(owner)
}

function RunsPanel(props: { sessionId: string }): React.ReactNode {
	const t = useTranslate(ctx)
	// The Host turns this into the Session's working directory, which is the
	// workspace. The page never names a path: its slots hand it no workspace list.
	const session = props.sessionId

	const [status, setStatus] = React.useState<'loading' | 'ready' | 'error'>('loading')
	const [error, setError] = React.useState<string | null>(null)
	const [busy, setBusy] = React.useState(false)
	const [draft, setDraft] = React.useState<Draft | null>(null)
	const [formError, setFormError] = React.useState<string | null>(null)
	const [deleteTarget, setDeleteTarget] = React.useState<{ config: ConfigView; workspace: string } | null>(null)
	const [logs, setLogs] = React.useState<LogSubject | null>(null)
	const [logsMaximized, setLogsMaximized] = React.useState(false)
	const [pageVisible, setPageVisible] = React.useState(true)
	const pageRef = React.useRef<HTMLDivElement | null>(null)
	const logOwner = React.useRef({})
	const logsOpen = logs !== null

	React.useEffect(() => {
		if (!logsOpen) return
		claimLogModal(logOwner.current, () => setLogs(null))
		return () => releaseLogModal(logOwner.current)
	}, [logsOpen])

	/** The store New writes to; null means the Session's own directory. */
	const [store, setStore] = React.useState<string | null>(null)
	const [stores, setStores] = React.useState<StoreRow[]>([])
	const [workspaceRoot, setWorkspaceRoot] = React.useState<WorkspaceGroupRoot | null>(null)
	const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set())
	const [filter, setFilter] = React.useState<RunFilter>('all')
	const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set())

	const activeRef = React.useRef(session)
	activeRef.current = session
	/** The Session whose stores have been initialised, so refreshes preserve the open state. */
	const initRef = React.useRef<string | null>(null)

	const rootStore = stores.find((row) => row.relative === '')?.workspace ?? null
	const targetWorkspace = store ?? rootStore
	const targetStore = targetWorkspace === null ? undefined : stores.find((row) => row.workspace === targetWorkspace)
	const canCreate = targetStore !== undefined && targetStore.removed !== true

	/** Put one store's fresh configs back into the tree. */
	const mergeStore = React.useCallback((workspace: string, configs: ConfigView[]): void => {
		setStores((current) =>
			current.flatMap((row) => {
				if (row.workspace !== workspace) return [row]
				// An empty checkout other than the workspace root would be a row
				// that leads nowhere; remove it when its last config disappears.
				if (row.relative !== '' && configs.length === 0) return []
				return [{ ...row, configs, count: configs.length }]
			}),
		)
	}, [])

	// The Session's directory is the base; a checkout that keeps its branches as
	// sibling worktrees (`main/`, `feat/`) holds configs below it. Each store
	// arrives with its configs, so every worktree can be expanded in one tree.
	const discover = React.useCallback(
		async (target: string): Promise<void> => {
			try {
				const value = await call({ action: 'stores', sessionId: target })
				if (activeRef.current !== target) return
				const rows = await Promise.all(
					(value.stores ?? []).map(async (row) => {
						// A Host that predates the tree response carries no configs; read
						// them with the list action so the page still renders.
						let configs = row.configs
						if (!Array.isArray(configs)) {
							try {
								const listed = await call({ action: 'list', sessionId: target, workspace: row.workspace })
								configs = listed.configs ?? []
							} catch {
								configs = []
							}
						}
						return { ...row, configs, count: configs.length }
					}),
				)
				if (activeRef.current !== target) return
				const visible = rows.filter((row) => row.relative === '' || row.configs.length > 0)
				setStores(visible)
				setWorkspaceRoot(value.workspaceRoot ?? null)
				setStatus('ready')
				setError(null)
				if (initRef.current !== target) {
					initRef.current = target
					const root = visible.find((row) => row.relative === '')
					const saved = readSavedStore(target)
					const savedRow =
						saved === null ? undefined : visible.find((row) => row.workspace === saved && row.removed !== true)
					const chosen =
						savedRow ??
						(root !== undefined && root.removed !== true && root.configs.length > 0
							? root
							: (visible.find((row) => row.removed !== true && row.configs.length > 0) ?? root))
					setStore(chosen === undefined || chosen.workspace === root?.workspace ? null : chosen.workspace)
					setExpanded(new Set(chosen === undefined ? [] : [chosen.workspace]))
				} else {
					setStore((current) => {
						const workspace = current ?? visible.find((row) => row.relative === '')?.workspace ?? null
						if (workspace !== null && visible.some((row) => row.workspace === workspace)) return current
						const root = visible.find((row) => row.relative === '')
						const fallback =
							root !== undefined && root.removed !== true && root.configs.length > 0
								? root
								: (visible.find((row) => row.removed !== true && row.configs.length > 0) ?? root)
						return fallback === undefined || fallback.workspace === root?.workspace ? null : fallback.workspace
					})
				}
			} catch (cause) {
				if (activeRef.current !== target) return
				setError(format(t('error.load'), { message: cause instanceof Error ? cause.message : String(cause) }))
				setStatus('error')
			}
		},
		[t],
	)

	/** Expand or collapse one worktree, selecting it for the New button as well. */
	const pickStore = React.useCallback(
		(workspace: string, isRoot: boolean): void => {
			const next = isRoot ? null : workspace
			writeSavedStore(session, next)
			setStore(next)
			setExpanded((current) => {
				const updated = new Set(current)
				if (updated.has(workspace)) updated.delete(workspace)
				else updated.add(workspace)
				return updated
			})
		},
		[session],
	)

	React.useEffect(() => {
		setStore(null)
		setStores([])
		setWorkspaceRoot(null)
		setExpanded(new Set())
		setFilter('all')
		setCollapsed(new Set())
		setError(null)
		setLogs(null)
		setLogsMaximized(false)
		setDraft(null)
		setFormError(null)
		setDeleteTarget(null)
		if (session === '') {
			setStatus('error')
			setError(t('page.noWorkspace'))
			return
		}
		setStatus('loading')
		initRef.current = null
		void discover(session)
	}, [session, discover, t])

	// DSH keeps every Session's right Sidebar mounted and hides inactive ones.
	// A portaled dialog lies outside that hidden subtree, so it may only be
	// rendered while this Session's page is actually on screen.
	React.useEffect(() => {
		const node = pageRef.current
		if (node === null || typeof IntersectionObserver === 'undefined') return
		const observer = new IntersectionObserver((entries) => {
			const entry = entries[entries.length - 1]
			if (entry !== undefined) setPageVisible(entry.isIntersecting)
		})
		observer.observe(node)
		return () => observer.disconnect()
	}, [])

	// If the selected worktree loses its last configuration, keep New pointing
	// at a store that is still shown.
	React.useEffect(() => {
		if (stores.length === 0) return
		const activeWorkspace = store ?? stores.find((row) => row.relative === '')?.workspace ?? null
		if (activeWorkspace === null || stores.some((row) => row.workspace === activeWorkspace)) return
		const root = stores.find((row) => row.relative === '')
		const fallback =
			root !== undefined && root.removed !== true && root.configs.length > 0
				? root
				: (stores.find((row) => row.removed !== true && row.configs.length > 0) ?? root)
		setStore(fallback === undefined || fallback.workspace === root?.workspace ? null : fallback.workspace)
	}, [stores, store])

	// A running process changes state without anyone touching the page, so the
	// tree re-reads itself while something is up.
	const anyRunning = stores.some(
		(row) =>
			row.configs.some((config) => config.running) ||
			(row.environments ?? []).some(
				(environment) =>
					environment.server?.alive === true || environment.clients.some((client) => client.run?.alive === true),
			),
	)
	React.useEffect(() => {
		if (!anyRunning || session === '') return
		const timer = window.setInterval(() => void discover(session), POLL_MS)
		return () => window.clearInterval(timer)
	}, [anyRunning, session, discover])

	// The log tail follows a live process; a finished one keeps its last lines.
	// The panel reads once as soon as it opens, then follows the process while it
	// is alive; a finished process keeps the lines already read.
	const readLogs = React.useCallback(
		async (workspace: string, runId: string): Promise<void> => {
			try {
				const value = await call({ action: 'logs', sessionId: session, workspace, run: runId, lines: LOG_LINES })
				if (value.logs === undefined) return
				const log = value.logs
				setLogs((current) =>
					current === null || current.runId !== runId
						? current
						: {
								...current,
								lines: log.lines,
								alive: log.alive,
								kind: log.kind ?? current.kind,
							},
				)
			} catch {
				// A failed read keeps the lines already on screen.
			}
		},
		[session],
	)

	React.useEffect(() => {
		if (logs === null || logs.runId === null) return
		void readLogs(logs.workspace, logs.runId)
	}, [logs?.workspace, logs?.runId, readLogs])

	React.useEffect(() => {
		if (logs === null || logs.runId === null || !logs.alive) return
		const { workspace, runId } = logs
		const timer = window.setInterval(() => void readLogs(workspace, runId), 1500)
		return () => window.clearInterval(timer)
	}, [logs?.workspace, logs?.runId, logs?.alive, readLogs])

	const run = React.useCallback(
		async (workspace: string, body: Record<string, unknown>, label: string): Promise<RouteValue | undefined> => {
			setBusy(true)
			setError(null)
			try {
				const value = await call({ ...body, sessionId: session, workspace })
				if (value.configs !== undefined) mergeStore(workspace, value.configs)
				return value
			} catch (cause) {
				const message = format(t(label), { message: cause instanceof Error ? cause.message : String(cause) })
				setError(message)
				return undefined
			} finally {
				setBusy(false)
			}
		},
		[mergeStore, session, t],
	)

	/** An environment action changes runs of several configs; re-read the tree. */
	const environmentAction = React.useCallback(
		async (workspace: string, body: Record<string, unknown>): Promise<boolean> => {
			const value = await run(workspace, body, 'error.write')
			if (value === undefined) return false
			await discover(session)
			return true
		},
		[discover, run, session],
	)

	const startEnvironment = React.useCallback(
		(workspace: string, environment: EnvironmentView): Promise<boolean> =>
			environmentAction(workspace, { action: 'environment-start', environment: environment.id }),
		[environmentAction],
	)

	const joinEnvironment = React.useCallback(
		(workspace: string, environment: EnvironmentView, identity: string): Promise<boolean> =>
			environmentAction(workspace, { action: 'environment-join', environment: environment.id, identity }),
		[environmentAction],
	)

	const stopEnvironment = React.useCallback(
		(workspace: string, environment: EnvironmentView, identity?: string): Promise<boolean> =>
			environmentAction(workspace, {
				action: 'environment-stop',
				environment: environment.id,
				...(identity === undefined ? {} : { identity }),
			}),
		[environmentAction],
	)

	const openLogs = React.useCallback((config: ConfigView, workspace: string, runId?: string): void => {
		const runs = runsOfConfig(config)
		const id = runId ?? ([...runs].reverse().find((run) => run.alive) ?? runs.at(-1))?.runId ?? null
		const chosen = runs.find((run) => run.runId === id)
		setLogsMaximized(false)
		setLogs({
			title: config.id,
			runId: id,
			workspace,
			kind: configKind(config),
			lines: [],
			alive: id !== null && (chosen?.alive ?? config.running),
		})
	}, [])

	const sendCommand = React.useCallback(
		async (command: string): Promise<void> => {
			const current = logs
			if (current === null || current.runId === null) return
			await call({
				action: 'command',
				sessionId: session,
				workspace: current.workspace,
				run: current.runId,
				command,
			})
			await readLogs(current.workspace, current.runId)
		},
		[logs, readLogs, session],
	)

	const selectRun = React.useCallback((run: RunView): void => {
		setLogs((current) => (current === null ? current : { ...current, runId: run.runId, lines: [], alive: run.alive }))
	}, [])

	const stopRun = React.useCallback(
		async (runId: string): Promise<void> => {
			const current = logs
			if (current === null) return
			const value = await run(current.workspace, { action: 'stop', run: runId }, 'error.write')
			if (value === undefined) return
			setLogs((subject) =>
				subject !== null && subject.workspace === current.workspace && subject.runId === runId
					? { ...subject, alive: false }
					: subject,
			)
			await readLogs(current.workspace, runId)
		},
		[logs, readLogs, run],
	)

	const start = React.useCallback(
		async (config: ConfigView, workspace: string): Promise<void> => {
			await run(workspace, { action: 'start', id: config.id }, 'error.write')
		},
		[run],
	)

	const submit = React.useCallback(async (): Promise<void> => {
		if (draft === null) return
		const id = draft.id.trim()
		const renamed = draft.originalId !== null && draft.originalId !== id
		const storeConfigs = stores.find((row) => row.workspace === draft.workspace)?.configs ?? []
		if (renamed && storeConfigs.some((config) => config.id === id)) {
			setFormError(t('editor.idExists'))
			return
		}
		setFormError(null)
		setBusy(true)
		try {
			const value = await call({
				action: 'save',
				sessionId: session,
				workspace: draft.workspace,
				config: draftConfig(draft),
				...(renamed ? { previousId: draft.originalId } : {}),
			})
			if (value.configs !== undefined) mergeStore(draft.workspace, value.configs)
			setDraft(null)
		} catch (cause) {
			setFormError(format(t('error.write'), { message: cause instanceof Error ? cause.message : String(cause) }))
		} finally {
			setBusy(false)
		}
	}, [draft, mergeStore, session, stores, t])

	const remove = React.useCallback(async (): Promise<void> => {
		if (deleteTarget === null) return
		const { config, workspace } = deleteTarget
		setDeleteTarget(null)
		await run(workspace, { action: 'delete', id: config.id }, 'error.write')
	}, [deleteTarget, run])

	const patchDraft = React.useCallback((patch: Partial<Draft>): void => {
		setDraft((current) => (current === null ? current : { ...current, ...patch }))
	}, [])

	/** The open draft holds something the store does not. */
	const draftConfigs = draft === null ? [] : (stores.find((row) => row.workspace === draft.workspace)?.configs ?? [])
	const dirty = draft !== null && isDirty(draft, draftConfigs)

	const newDraft = (): void => {
		if (targetWorkspace === null || !canCreate) return
		if (dirty && !window.confirm(t('editor.discard'))) return
		setFormError(null)
		setDraft(emptyDraft(targetWorkspace))
	}

	const closeDraft = React.useCallback((): void => {
		if (dirty && !window.confirm(t('editor.discard'))) return
		setDraft(null)
	}, [dirty, t])

	// The workspace is fixed by the Session, so a refresh reads the whole tree.
	const refresh = React.useCallback((): void => {
		void discover(session)
	}, [discover, session])

	const toggleGroup = React.useCallback((key: string): void => {
		setCollapsed((current) => {
			const next = new Set(current)
			if (next.has(key)) next.delete(key)
			else next.add(key)
			return next
		})
	}, [])

	const changeFilter = (next: RunFilter): void => {
		setFilter(next)
		setCollapsed(new Set())
		if (next === 'all') return
		setExpanded((current) => {
			const updated = new Set(current)
			for (const row of stores) {
				if (row.configs.some((config) => matchesRunFilter(config, next))) updated.add(row.workspace)
			}
			return updated
		})
	}

	const configCount = stores.reduce((sum, row) => sum + row.configs.length, 0)
	const runningCount = stores.reduce(
		(sum, row) =>
			sum + row.configs.reduce((count, config) => count + runsOfConfig(config).filter((run) => run.alive).length, 0),
		0,
	)
	const environmentEntries = stores.flatMap((row) =>
		(row.environments ?? []).map((environment) => ({
			environment,
			workspace: row.workspace,
			storeTitle: row.title,
		})),
	)
	const filterActive = filter !== 'all'
	let treeStores = stores.flatMap((row) => {
		if (!filterActive) return [row]
		const configs = row.configs.filter((config) => matchesRunFilter(config, filter))
		return configs.length === 0 ? [] : [{ ...row, configs, count: configs.length }]
	})
	// The legacy tree always needs its Session root as a structural row, even
	// when the root itself has no configuration that matches the filter.
	if (filterActive && workspaceRoot === null && treeStores.length > 0) {
		const root = stores.find((row) => row.relative === '')
		if (root !== undefined && !treeStores.some((row) => row.workspace === root.workspace)) {
			treeStores = [{ ...root, configs: [], count: 0 }, ...treeStores]
		}
	}
	const treeConfigCount = treeStores.reduce((sum, row) => sum + row.configs.length, 0)
	const logConfig =
		logs === null
			? undefined
			: stores.find((row) => row.workspace === logs.workspace)?.configs.find((config) => config.id === logs.title)
	const logRuns = logConfig === undefined ? [] : runsOfConfig(logConfig)
	const selectedRun = logs === null ? undefined : logRuns.find((run) => run.runId === logs.runId)

	return (
		<>
			<style>{CSS}</style>
			<div className="mcd-page" ref={pageRef}>
				<div className="mcd-page-head">
					<div className="mcd-heading">
						{status === 'ready' ? (
							<span className="mcd-heading-summary">
								{format(t('page.summary'), { configs: configCount, running: runningCount })}
							</span>
						) : null}
					</div>
					<div className="mcd-head-actions">
						<Button
							variant="ghost"
							size="sm"
							className="mcd-icon"
							aria-label={t('action.refresh')}
							title={t('action.refresh')}
							disabled={busy || session === ''}
							onClick={refresh}
						>
							<IconRefreshOutlineRegular size={16} />
						</Button>
						<Button
							variant="primary"
							size="sm"
							icon={<IconPlusOutlineRegular size={16} />}
							disabled={busy || session === '' || !canCreate}
							onClick={newDraft}
						>
							{t('action.new')}
						</Button>
					</div>
				</div>

				{status === 'ready' && configCount > 0 ? (
					<div className="mcd-filter-bar">
						<SegmentedControl
							value={filter}
							label={t('filter.label')}
							options={[
								{ value: 'all', label: t('filter.all') },
								{ value: 'running', label: t('filter.running') },
								{ value: 'idle', label: t('filter.idle') },
							]}
							onChange={(next: RunFilter) => changeFilter(next)}
						/>
					</div>
				) : null}

				<div className="mcd-page-scroll">
					{error === null ? null : (
						<div className="mcd-error" role="alert">
							{error}
						</div>
					)}

					<EnvironmentPanel
						entries={environmentEntries}
						busy={busy}
						t={t}
						onStart={startEnvironment}
						onJoin={joinEnvironment}
						onStop={stopEnvironment}
					/>

					{status === 'loading' && configCount === 0 ? <div className="mcd-empty">{t('page.loading')}</div> : null}

					{status === 'ready' && filterActive && configCount > 0 && treeConfigCount === 0 ? (
						<div className="mcd-empty">{t('filter.empty')}</div>
					) : null}

					<StoreTree
						entries={treeStores}
						active={targetWorkspace}
						expanded={expanded}
						collapsed={collapsed}
						onPick={pickStore}
						onToggleGroup={toggleGroup}
						label={t('stores.tree')}
						outsideLabel={t('stores.outside')}
						removedLabel={t('stores.removed')}
						rootTitle={workspaceRoot?.title}
						renderConfig={(config, workspace) => (
							<ConfigRow
								key={config.id}
								config={config}
								busy={busy}
								readOnly={
									config.unavailable === true || stores.find((row) => row.workspace === workspace)?.removed === true
								}
								t={t}
								onStart={() => void start(config, workspace)}
								onLogs={() => openLogs(config, workspace)}
								onEdit={() => {
									setFormError(null)
									setDraft(draftOf(config, workspace))
								}}
								onDelete={() => setDeleteTarget({ config, workspace })}
							/>
						)}
					/>

					{status === 'ready' && session !== '' && configCount === 0 ? (
						<div className="mcd-empty">
							<span className="mcd-empty-icon">
								<IconFlatListOutlineRegular size={20} />
							</span>
							<span>{t('list.empty')}</span>
						</div>
					) : null}
				</div>
			</div>

			{!pageVisible ? null : (
				<>
					{draft === null ? null : (
						<ConfigEditor
							draft={draft}
							busy={busy}
							error={formError}
							t={t}
							onPatch={patchDraft}
							onSubmit={() => void submit()}
							onClose={closeDraft}
						/>
					)}

					{deleteTarget === null ? null : (
						<Modal
							open
							onClose={() => setDeleteTarget(null)}
							title={t('delete.title')}
							closeLabel={t('action.close')}
							footer={
								<>
									<Button variant="outline" data-modal-autofocus onClick={() => setDeleteTarget(null)}>
										{t('action.cancel')}
									</Button>
									<Button variant="outline" className="mcd-danger" disabled={busy} onClick={() => void remove()}>
										{t('action.delete')}
									</Button>
								</>
							}
						>
							<p className="mcd-confirm-title">{deleteTarget.config.id}</p>
							<p className="mcd-confirm-text">
								{format(t('delete.confirm'), { path: configPath(deleteTarget.config.id) })}
							</p>
						</Modal>
					)}

					{logs === null ? null : (
						<Modal
							open
							onClose={() => setLogs(null)}
							title={logs.title}
							headerExtra={
								<span className="mcd-log-header-actions">
									{logs.runId === null ? null : (
										<span className="mcd-log-status">
											<StateDot state={logs.alive ? 'ongoing' : 'idle'} />
											<span>{logs.alive ? t('logs.running') : t('logs.exited')}</span>
											{selectedRun === undefined ? null : (
												<span className="mcd-run-origin">{originLabel(selectedRun.origin, t)}</span>
											)}
											{logs.alive && logRuns.length <= 1 ? (
												<Button
													variant="ghost"
													size="sm"
													className="mcd-icon"
													aria-label={
														selectedRun === undefined
															? t('action.stop')
															: format(t('runs.stopPid'), { pid: selectedRun.pid })
													}
													title={
														selectedRun === undefined
															? t('action.stop')
															: format(t('runs.stopPid'), { pid: selectedRun.pid })
													}
													disabled={busy}
													onClick={() => {
														if (logs.runId !== null) void stopRun(logs.runId)
													}}
												>
													<IconStopFillRegular size={14} />
												</Button>
											) : null}
										</span>
									)}
									<Button
										variant="ghost"
										size="sm"
										className="mcd-icon mcd-log-maximize"
										aria-label={logsMaximized ? t('logs.restore') : t('logs.maximize')}
										title={logsMaximized ? t('logs.restore') : t('logs.maximize')}
										aria-pressed={logsMaximized}
										onClick={() => setLogsMaximized((value) => !value)}
									>
										{logsMaximized ? (
											<IconMinimizeOutlineRegular size={14} />
										) : (
											<IconMaximizeOutlineRegular size={14} />
										)}
									</Button>
								</span>
							}
							closeLabel={t('action.close')}
							className={`mcd-logs${logsMaximized ? ' is-maximized' : ''}`}
						>
							<div className="mcd-log-main">
								{logs.runId !== null && logRuns.length > 1 ? (
									<div className="mcd-log-instances-bar">
										<span className="mcd-log-instances-title">
											{t('runs.instances')}
											<span className="mcd-log-instances-count">{logRuns.length}</span>
										</span>
										<div className="mcd-log-instances" role="tablist" aria-label={t('runs.instances')}>
											{[...logRuns].reverse().map((run) => {
												const clock = clockOf(run.startedAt)
												const origin = originLabel(run.origin, t)
												return (
													<div
														key={run.runId}
														className={`mcd-log-instance${run.runId === logs.runId ? ' is-selected' : ''}`}
													>
														<button
															type="button"
															role="tab"
															aria-selected={run.runId === logs.runId}
															className="mcd-log-instance-tab"
															aria-label={`${format(t('runs.viewPid'), { pid: run.pid })} · ${origin}`}
															title={
																run.startedAt === ''
																	? `PID ${run.pid}`
																	: `${new Date(run.startedAt).toLocaleString()} · PID ${run.pid}`
															}
															onClick={() => selectRun(run)}
														>
															<StateDot state={run.alive ? 'ongoing' : 'idle'} size={10} />
															{clock === '' ? null : <span className="mcd-log-instance-time">{clock}</span>}
															<span className="mcd-log-instance-meta">
																PID {run.pid}
																{run.jdwpPort === undefined ? '' : ` · JDWP ${run.jdwpPort}`}
															</span>
															<span className="mcd-run-origin">{origin}</span>
														</button>
														{run.alive ? (
															<Button
																variant="ghost"
																size="sm"
																className="mcd-icon mcd-log-instance-stop"
																aria-label={format(t('runs.stopPid'), { pid: run.pid })}
																title={format(t('runs.stopPid'), { pid: run.pid })}
																disabled={busy}
																onClick={() => void stopRun(run.runId)}
															>
																<IconStopFillRegular size={12} />
															</Button>
														) : null}
													</div>
												)
											})}
										</div>
									</div>
								) : null}
								<LogBody subject={logs} empty={logs.runId === null ? t('logs.noRun') : t('logs.empty')} />
								{logs.kind === 'server' && logs.runId !== null ? (
									<ConsoleBar runId={logs.runId} t={t} disabled={!logs.alive} onSubmit={sendCommand} />
								) : null}
							</div>
						</Modal>
					)}
				</>
			)}
		</>
	)
}

const ANSI_COLOR_VARS: Record<AnsiColor, string> = {
	black: 'var(--dsw-alias-label-tertiary)',
	red: 'var(--dsw-alias-state-error-primary)',
	green: 'var(--dsw-alias-state-success-primary)',
	yellow: 'var(--dsw-alias-state-warn-primary)',
	blue: 'var(--dsw-alias-state-business-primary)',
	magenta: 'var(--dsw-alias-brand-primary)',
	cyan: 'var(--dsw-alias-label-primary-bluish)',
	white: 'var(--dsw-alias-label-primary)',
}

function ansiSpanStyle(style: AnsiStyle): React.CSSProperties | undefined {
	const result: React.CSSProperties = {}
	if (style.color !== undefined) result.color = ANSI_COLOR_VARS[style.color]
	if (style.bold === true) result.fontWeight = 600
	if (style.dim === true) result.opacity = 0.65
	if (style.italic === true) result.fontStyle = 'italic'
	if (style.underline === true) result.textDecoration = 'underline'
	return Object.keys(result).length === 0 ? undefined : result
}

/** The server console's command line; history follows the usual Up/Down keys. */
function ConsoleBar({
	runId,
	t,
	disabled,
	onSubmit,
}: {
	runId: string
	t: Translate
	disabled: boolean
	onSubmit: (command: string) => Promise<void>
}): React.ReactNode {
	const [value, setValue] = React.useState('')
	const [busy, setBusy] = React.useState(false)
	const [error, setError] = React.useState<string | null>(null)
	const history = React.useRef<string[]>([])
	const cursor = React.useRef<number | null>(null)
	const generation = React.useRef(0)

	// Switching instances reuses this form, so clear what belonged to the old run.
	React.useEffect(() => {
		generation.current += 1
		setValue('')
		setBusy(false)
		setError(null)
		history.current = []
		cursor.current = null
	}, [runId])

	const submit = async (): Promise<void> => {
		const command = value.trim()
		if (command === '' || busy || disabled) return
		const started = generation.current
		setBusy(true)
		setError(null)
		try {
			await onSubmit(command)
			if (generation.current !== started) return
			history.current = [...history.current.filter((entry) => entry !== command), command].slice(-50)
			cursor.current = null
			setValue('')
		} catch (cause) {
			if (generation.current !== started) return
			setError(format(t('console.error'), { message: cause instanceof Error ? cause.message : String(cause) }))
		} finally {
			if (generation.current === started) setBusy(false)
		}
	}

	return (
		<form
			className="mcd-console"
			onSubmit={(event) => {
				event.preventDefault()
				void submit()
			}}
		>
			{error === null ? null : (
				<div className="mcd-console-error" role="alert">
					{error}
				</div>
			)}
			<div className="mcd-console-line">
				<span className="mcd-console-prompt">&gt;</span>
				<Input
					className="mcd-console-field"
					value={value}
					disabled={disabled || busy}
					placeholder={disabled ? t('console.exited') : t('console.placeholder')}
					aria-label={t('console.placeholder')}
					data-modal-autofocus={disabled ? undefined : true}
					onChange={(event) => {
						cursor.current = null
						setValue(event.target.value)
					}}
					onKeyDown={(event) => {
						if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
						if (history.current.length === 0) return
						event.preventDefault()
						if (event.key === 'ArrowUp') {
							const next = cursor.current === null ? history.current.length - 1 : Math.max(0, cursor.current - 1)
							cursor.current = next
							setValue(history.current[next] ?? '')
						} else if (cursor.current === null) {
							setValue('')
						} else {
							const next = cursor.current + 1
							if (next >= history.current.length) {
								cursor.current = null
								setValue('')
							} else {
								cursor.current = next
								setValue(history.current[next] ?? '')
							}
						}
					}}
				/>
				<Button
					variant="ghost"
					size="sm"
					className="mcd-icon"
					icon={<IconArrowUpOutlineRegular size={15} />}
					aria-label={t('console.send')}
					title={t('console.send')}
					disabled={disabled || busy || value.trim() === ''}
				/>
			</div>
		</form>
	)
}

/** The scrolling tail; ANSI SGR sequences from the logger become styled spans. */
function LogBody({ subject, empty }: { subject: LogSubject; empty: string }): React.ReactNode {
	const ref = React.useRef<HTMLPreElement | null>(null)
	const atBottom = React.useRef(true)
	const lines = subject.lines
	const spans = React.useMemo(() => parseAnsi(lines.join('\n')), [lines])
	const emptyLines = lines.length === 0

	// Instance switches reuse this one <pre>: reset its position instead of
	// remounting the body, so an earlier log view cannot be left behind.
	React.useEffect(() => {
		atBottom.current = true
		const node = ref.current
		if (node !== null) node.scrollTop = node.scrollHeight
	}, [subject.runId])

	React.useEffect(() => {
		const node = ref.current
		if (node === null || !atBottom.current) return
		node.scrollTop = node.scrollHeight
	}, [lines])

	return (
		<pre
			className={emptyLines ? 'mcd-log mcd-log-empty' : 'mcd-log'}
			ref={ref}
			onScroll={(event: React.UIEvent<HTMLPreElement>) => {
				const node = event.currentTarget
				atBottom.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
			}}
		>
			{emptyLines
				? empty
				: spans.map((span, index) => (
						<span key={index} style={ansiSpanStyle(span.style)}>
							{span.text}
						</span>
					))}
		</pre>
	)
}

/** Services the Client half depends on. */
export const inject = ['slots', 'locale', 'sidebarRightTabs', 'sidebarRight']

/** The right Sidebar's page: a class for the reason below, wrapping the hook-using page. */
class RunsPage extends React.Component<{ sessionId?: string }, Record<string, never>> {
	override render(): React.ReactNode {
		return React.createElement(
			'span',
			{ className: 'mcd-page-host' },
			React.createElement(RunsPanel, { sessionId: (this.props as { sessionId?: string }).sessionId ?? '' }),
		)
	}
}

/**
 * The composer button that opens the page in the right Sidebar.
 *
 * A class, not a function component: the slot registry binds a registered
 * component as a plain function while it wires the entry, so a function that
 * reads props or calls hooks is dropped without a diagnostic. The class holds no
 * state and renders one button in a span: a Fragment root is dropped too.
 */
class Launcher extends React.Component<Record<string, never>, Record<string, never>> {
	override render(): React.ReactNode {
		// The button carries its own styles: the page may not be open yet, and the
		// host's global button fill would otherwise show through as a grey square.
		return React.createElement(
			'span',
			{ className: 'mcd-icon' },
			React.createElement('style', null, CSS),
			React.createElement(
				Button,
				{
					variant: 'ghost',
					size: 'sm',
					className: 'mcd-icon',
					'aria-label': '启动配置',
					title: '启动配置',
					onClick: () => ctx.sidebarRight.openTab(TAB_KIND),
				},
				React.createElement(IconPlayOutlineRegular, { size: 16 }),
			),
		)
	}
}

/** Register the dictionaries, the Sidebar page type, its body and the composer button. */
export function apply(context: ClientContext): void {
	ctx = context
	ctx.effect(() => ctx.locale.register(NS, DICT), 'minecraft-dev: dictionaries')
	ctx.effect(
		() =>
			ctx.sidebarRightTabs.register({
				id: PANEL_ID,
				kind: TAB_KIND,
				title: () => ctx.locale.bind(NS)('page.title'),
				guide: [
					{
						id: PANEL_ID + '-guide',
						order: 40,
						title: () => ctx.locale.bind(NS)('page.title'),
						description: () => ctx.locale.bind(NS)('page.guide'),
						icon: IconPlayOutlineRegular,
					},
				],
			}),
		'minecraft-dev: right sidebar tab type',
	)
	ctx.effect(
		() =>
			ctx.slots.inject('sidebar.right.pane.tab', () =>
				ctx.slots.register({ name: 'sidebar.right.pane.tab', key: PANEL_ID, locale: NS }, RunsPage as never),
			),
		'minecraft-dev: right sidebar page body',
	)
	ctx.effect(
		() =>
			ctx.slots.inject('conversation.input.left', () =>
				ctx.slots.register(
					{
						name: 'conversation.input.left',
						id: PANEL_ID + '-launcher',
						locale: NS,
						label: () => ctx.locale.bind(NS)('page.launcher'),
					},
					Launcher as never,
				),
			),
		'minecraft-dev: composer launcher',
	)
}

/** Whether a draft would change what the store holds. */
function isDirty(draft: Draft, configs: readonly ConfigView[]): boolean {
	const saved = draft.originalId === null ? undefined : configs.find((config) => config.id === draft.originalId)
	if (saved === undefined) {
		return (
			draft.id !== '' ||
			draft.description !== '' ||
			draft.task !== '' ||
			draft.command !== '' ||
			draft.args !== '' ||
			draft.env !== '' ||
			draft.windowWidth !== '' ||
			draft.windowHeight !== '' ||
			draft.classes !== ''
		)
	}
	// Submitting compares the same two shapes, so the guard cannot disagree with it.
	return JSON.stringify(draftConfig(draft)) !== JSON.stringify(draftConfig(draftOf(saved, draft.workspace)))
}

/** One configuration card: start on the left, identity and state in the middle, actions on the right. */
function ConfigRow({
	config,
	busy,
	readOnly,
	t,
	onStart,
	onLogs,
	onEdit,
	onDelete,
}: {
	config: ConfigView
	busy: boolean
	readOnly: boolean
	t: Translate
	onStart: () => void
	onLogs: () => void
	onEdit: () => void
	onDelete: () => void
}): React.ReactNode {
	const activeCount = runsOfConfig(config).filter((run) => run.alive).length
	const startLabel = activeCount > 0 ? t('action.startAnother') : t('action.start')
	const what = config.task ?? config.command ?? ''
	return (
		<div className="mcd-config">
			<Button
				variant="ghost"
				size="sm"
				className="mcd-config-start"
				icon={<IconPlayOutlineRegular size={15} />}
				aria-label={startLabel}
				title={readOnly ? t('runs.unavailable') : startLabel}
				disabled={busy || readOnly}
				onClick={onStart}
			/>
			<button type="button" className="mcd-config-open" onClick={onLogs}>
				<span className="mcd-config-head">
					<span className="mcd-config-id">{config.id}</span>
					<span className={`mcd-config-status${activeCount > 0 ? ' is-running' : ''}`}>
						<StateDot state={activeCount > 0 ? 'ongoing' : 'idle'} size={10} />
						<span>{activeCount > 0 ? format(t('runs.active'), { count: activeCount }) : t('runs.idle')}</span>
					</span>
				</span>
				<span className="mcd-config-meta">
					{config.description === undefined ? null : (
						<>
							<span className="mcd-config-desc" title={config.description}>
								{config.description}
							</span>
							<span className="mcd-config-sep">·</span>
						</>
					)}
					<span className="mcd-config-what" title={what}>
						{what}
					</span>
					{config.debug ? (
						<>
							<span className="mcd-config-sep">·</span>
							<span className="mcd-config-debug">JDWP {config.jdwpPort}</span>
						</>
					) : null}
				</span>
			</button>
			<div className="mcd-config-actions">
				<Button
					variant="ghost"
					size="sm"
					className="mcd-icon"
					aria-label={t('action.edit')}
					title={readOnly ? t('runs.unavailable') : t('action.edit')}
					disabled={busy || readOnly}
					onClick={onEdit}
				>
					<IconEditOutlineRegular size={16} />
				</Button>
				<Button
					variant="ghost"
					size="sm"
					className="mcd-icon mcd-danger"
					aria-label={t('action.delete')}
					title={readOnly ? t('runs.unavailable') : t('action.delete')}
					disabled={busy || readOnly}
					onClick={onDelete}
				>
					<IconTrashOutlineRegular size={16} />
				</Button>
			</div>
		</div>
	)
}

/** One environment with a server and its roster of player identities. */
function EnvironmentCard({
	environment,
	workspace,
	storeTitle,
	busy,
	t,
	onStart,
	onJoin,
	onStop,
}: {
	environment: EnvironmentView
	workspace: string
	storeTitle: string
	busy: boolean
	t: Translate
	onStart: (workspace: string, environment: EnvironmentView) => Promise<boolean>
	onJoin: (workspace: string, environment: EnvironmentView, identity: string) => Promise<boolean>
	onStop: (workspace: string, environment: EnvironmentView, identity?: string) => Promise<boolean>
}): React.ReactNode {
	const [identity, setIdentity] = React.useState('')
	const server = environment.server
	const liveClients = environment.clients.filter((client) => client.run?.alive === true)
	const liveCount = (server?.alive === true ? 1 : 0) + liveClients.length

	const submit = (event: React.FormEvent<HTMLFormElement>): void => {
		event.preventDefault()
		const name = identity.trim()
		if (name === '' || busy) return
		void onJoin(workspace, environment, name).then((ok) => {
			if (ok) setIdentity('')
		})
	}

	return (
		<div className="mcd-env-card">
			<div className="mcd-env-head">
				<div className="mcd-env-title">
					<span className="mcd-env-id">{environment.id}</span>
					{storeTitle === '' ? null : <span className="mcd-env-store">{storeTitle}</span>}
					{environment.address === undefined ? null : <span className="mcd-env-address">{environment.address}</span>}
				</div>
				<div className="mcd-env-actions">
					{environment.serverConfig !== undefined && server?.alive !== true ? (
						<Button
							variant="outline"
							size="sm"
							icon={<IconPlayOutlineRegular size={12} />}
							disabled={busy}
							onClick={() => void onStart(workspace, environment)}
						>
							{t('environments.start')}
						</Button>
					) : null}
					{liveCount > 0 ? (
						<Button
							variant="ghost"
							size="sm"
							icon={<IconStopFillRegular size={12} />}
							disabled={busy}
							onClick={() => void onStop(workspace, environment)}
						>
							{t('environments.stop')}
						</Button>
					) : null}
				</div>
			</div>
			{environment.description === undefined ? null : <p className="mcd-env-desc">{environment.description}</p>}
			<div className="mcd-env-members">
				<div className="mcd-env-member">
					<StateDot state={server?.alive === true ? 'ongoing' : 'idle'} size={10} />
					<span className="mcd-env-member-name is-server">{t('environments.server')}</span>
					<span className="mcd-env-member-detail">
						{environment.serverConfig === undefined
							? t('environments.noServer')
							: server?.alive === true
								? `pid ${server.pid}`
								: t('environments.offline')}
					</span>
				</div>
				{environment.clientConfig === undefined ? null : environment.clients.length === 0 ? (
					<div className="mcd-env-empty">{t('environments.noPlayers')}</div>
				) : (
					environment.clients.map((client) => {
						const run = client.run
						const alive = run?.alive === true
						return (
							<div className="mcd-env-member" key={client.identity}>
								<StateDot state={alive ? 'ongoing' : 'idle'} size={10} />
								<span className="mcd-env-member-name" title={client.identity}>
									{client.identity}
								</span>
								<span className="mcd-env-member-detail">
									{alive ? `${t('environments.online')} · pid ${run.pid}` : t('environments.offline')}
								</span>
								<span className="mcd-env-member-action">
									{alive ? (
										<Button
											variant="ghost"
											size="sm"
											disabled={busy}
											onClick={() => void onStop(workspace, environment, client.identity)}
										>
											{t('environments.leave')}
										</Button>
									) : (
										<Button
											variant="ghost"
											size="sm"
											disabled={busy}
											onClick={() => void onJoin(workspace, environment, client.identity)}
										>
											{t('environments.rejoin')}
										</Button>
									)}
								</span>
							</div>
						)
					})
				)}
			</div>
			{environment.clientConfig === undefined ? null : (
				<form className="mcd-env-join" onSubmit={submit}>
					<Input
						value={identity}
						onChange={(event) => setIdentity(event.target.value)}
						placeholder={t('environments.identityPlaceholder')}
						aria-label={t('environments.identity')}
						disabled={busy}
						spellCheck={false}
						autoComplete="off"
					/>
					<Button variant="outline" size="sm" type="submit" disabled={busy || identity.trim() === ''}>
						{t('environments.join')}
					</Button>
				</form>
			)}
		</div>
	)
}

/** All environments in the workspace tree, above the configuration tree. */
function EnvironmentPanel({
	entries,
	busy,
	t,
	onStart,
	onJoin,
	onStop,
}: {
	entries: Array<{ environment: EnvironmentView; workspace: string; storeTitle: string }>
	busy: boolean
	t: Translate
	onStart: (workspace: string, environment: EnvironmentView) => Promise<boolean>
	onJoin: (workspace: string, environment: EnvironmentView, identity: string) => Promise<boolean>
	onStop: (workspace: string, environment: EnvironmentView, identity?: string) => Promise<boolean>
}): React.ReactNode {
	if (entries.length === 0) return null
	return (
		<section className="mcd-env-section" aria-label={t('environments.title')}>
			<div className="mcd-env-section-title">{t('environments.title')}</div>
			{entries.map(({ environment, workspace, storeTitle }) => (
				<EnvironmentCard
					key={`${workspace}:${environment.id}`}
					environment={environment}
					workspace={workspace}
					storeTitle={storeTitle}
					busy={busy}
					t={t}
					onStart={onStart}
					onJoin={onJoin}
					onStop={onStop}
				/>
			))}
		</section>
	)
}

/**
 * The workspace tree and the configurations it contains: every worktree
 * expands its own configuration rows, and path-only branches fold their
 * descendants.
 */
function StoreTree({
	entries,
	active,
	expanded,
	collapsed,
	onPick,
	onToggleGroup,
	label,
	outsideLabel,
	removedLabel,
	rootTitle,
	renderConfig,
}: {
	entries: readonly StoreRow[]
	active: string | null
	expanded: ReadonlySet<string>
	collapsed: ReadonlySet<string>
	onPick: (workspace: string, isRoot: boolean) => void
	onToggleGroup: (key: string) => void
	label: string
	outsideLabel: string
	removedLabel: string
	rootTitle?: string
	renderConfig: (config: ConfigView, workspace: string) => React.ReactNode
}): React.ReactNode {
	const rows = storeTree(entries, outsideLabel, rootTitle)
	const visibleRows = visibleStoreTreeRows(rows, collapsed)
	const rootEntry = entries.find((row) => row.relative === '')
	const rootWorkspace = rootEntry?.workspace ?? null
	// An empty tree says nothing; an empty page shows its own message. A populated
	// DSH Workspace group stays even when it has only one child.
	if (rows.length === 0) return null
	if (
		(rootTitle !== undefined && entries.every((row) => row.configs.length === 0)) ||
		(rootTitle === undefined &&
			rows.length === 1 &&
			rows[0]?.workspace === rootWorkspace &&
			(rootEntry?.configs.length ?? 0) === 0)
	) {
		return null
	}
	return (
		<div className="mcd-tree" role="tree" aria-label={label}>
			{visibleRows.map((row: StoreTreeRow) => {
				const indent = { paddingLeft: 4 + row.depth * 14 }
				const entry = row.workspace === null ? undefined : entries.find((item) => item.workspace === row.workspace)
				const configs = entry?.configs ?? []
				const branch = row.workspace === null && row.hasChildren
				const expandable = branch || (row.workspace !== null && configs.length > 0)
				const open = branch ? !collapsed.has(row.key) : expandable && expanded.has(row.workspace as string)
				const content = (
					<>
						<span className={`mcd-tree-twist${expandable && !open ? ' is-collapsed' : ''}`}>
							{expandable ? <IconChevronDownOutlineRegular size={12} /> : null}
						</span>
						<span className="mcd-tree-icon">
							<IconFolderOutlineRegular size={14} />
						</span>
						<span className="mcd-tree-label">{row.label}</span>
						{row.removed === true ? <span className="mcd-tree-removed">{removedLabel}</span> : null}
						{row.detail === '' ? null : <span className="mcd-tree-detail">{row.detail}</span>}
						<span className="mcd-tree-count">{row.count}</span>
					</>
				)
				if (row.workspace === null) {
					if (!branch) {
						return (
							<div key={row.key} className={`mcd-tree-row${row.key === 'root' ? ' is-root' : ''}`} style={indent}>
								{content}
							</div>
						)
					}
					return (
						<button
							key={row.key}
							type="button"
							role="treeitem"
							aria-expanded={open}
							className={`mcd-tree-row mcd-tree-branch${row.key === 'root' ? ' is-root' : ''}`}
							style={indent}
							onClick={() => onToggleGroup(row.key)}
						>
							{content}
						</button>
					)
				}
				const isActive = row.workspace === active
				const workspace = row.workspace
				return (
					<React.Fragment key={row.key}>
						<button
							type="button"
							role="treeitem"
							aria-selected={isActive}
							aria-expanded={expandable ? open : undefined}
							className={`mcd-tree-node${isActive ? ' is-active' : ''}`}
							style={indent}
							onClick={() => onPick(workspace, workspace === rootWorkspace)}
						>
							{content}
						</button>
						{open ? (
							<div className="mcd-tree-configs" role="group" style={{ marginLeft: 18 + row.depth * 14 }}>
								{configs.map((config) => renderConfig(config, workspace))}
							</div>
						) : null}
					</React.Fragment>
				)
			})}
		</div>
	)
}

/**
 * The configuration editor: one configuration's fields, with the height of the
 * dialog so class directories and lists read on one line. Picking another
 * configuration happens in the page tree, not inside this dialog.
 */
function ConfigEditor({
	draft,
	busy,
	error,
	t,
	onPatch,
	onSubmit,
	onClose,
}: {
	draft: Draft
	busy: boolean
	error: string | null
	t: Translate
	onPatch: (patch: Partial<Draft>) => void
	onSubmit: () => void
	onClose: () => void
}): React.ReactNode {
	return (
		<Modal
			open
			onClose={onClose}
			title={draft.originalId === null ? t('editor.create') : t('editor.edit')}
			closeLabel={t('action.close')}
			className="mcd-editor"
			footer={
				<>
					<Button variant="outline" onClick={onClose}>
						{t('action.cancel')}
					</Button>
					<Button variant="primary" disabled={busy} onClick={onSubmit}>
						{t('action.save')}
					</Button>
				</>
			}
		>
			<div className="mcd-editor-main">
				<div className="mcd-editor-file" title={configPath(draft.id)}>
					{configPath(draft.id)}
				</div>

				<div className="mcd-section">
					<div className="mcd-section-title">{t('editor.section.config')}</div>
					<div className="mcd-field">
						<label className="mcd-field-label" htmlFor="mcd-id">
							{t('editor.id')}
						</label>
						<Input
							id="mcd-id"
							className="mcd-field-short"
							aria-label={t('editor.id')}
							placeholder="client"
							value={draft.id}
							spellCheck={false}
							data-modal-autofocus
							onChange={(event: React.ChangeEvent<HTMLInputElement>) => onPatch({ id: event.target.value.trim() })}
						/>
					</div>
					<div className="mcd-field">
						<label className="mcd-field-label" htmlFor="mcd-description">
							{t('editor.description')}
						</label>
						<Input
							id="mcd-description"
							aria-label={t('editor.description')}
							placeholder={t('editor.descriptionHint')}
							value={draft.description}
							onChange={(event: React.ChangeEvent<HTMLInputElement>) => onPatch({ description: event.target.value })}
						/>
					</div>
				</div>

				<div className="mcd-section">
					<div className="mcd-section-title">{t('editor.section.run')}</div>
					<div className="mcd-field">
						<span className="mcd-field-label">{t('editor.kind')}</span>
						<SegmentedControl
							value={draft.kind}
							label={t('editor.kind')}
							options={[
								{ value: 'task', label: t('editor.kind.task') },
								{ value: 'command', label: t('editor.kind.command') },
							]}
							onChange={(next: 'task' | 'command') => onPatch({ kind: next })}
						/>
					</div>
					<div className="mcd-field">
						<label className="mcd-field-label" htmlFor="mcd-target">
							{draft.kind === 'task' ? t('editor.task') : t('editor.command')}
						</label>
						{draft.kind === 'task' ? (
							<Input
								id="mcd-target"
								className="mcd-field-mono"
								aria-label={t('editor.task')}
								value={draft.task}
								placeholder=":fabric:runClient"
								spellCheck={false}
								onChange={(event: React.ChangeEvent<HTMLInputElement>) => onPatch({ task: event.target.value })}
							/>
						) : (
							<Input
								id="mcd-target"
								className="mcd-field-mono"
								aria-label={t('editor.command')}
								value={draft.command}
								spellCheck={false}
								onChange={(event: React.ChangeEvent<HTMLInputElement>) => onPatch({ command: event.target.value })}
							/>
						)}
					</div>
					<div className="mcd-field">
						<label className="mcd-field-label" htmlFor="mcd-args" title={t('editor.argsHint')}>
							{t('editor.args')}
						</label>
						<textarea
							id="mcd-args"
							className="mcd-textarea"
							rows={3}
							aria-label={t('editor.args')}
							placeholder={t('editor.argsHint')}
							value={draft.args}
							onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => onPatch({ args: event.target.value })}
						/>
					</div>
					<div className="mcd-field">
						<label className="mcd-field-label" htmlFor="mcd-env" title={t('editor.envHint')}>
							{t('editor.env')}
						</label>
						<textarea
							id="mcd-env"
							className="mcd-textarea"
							rows={3}
							aria-label={t('editor.env')}
							placeholder={t('editor.envHint')}
							value={draft.env}
							onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => onPatch({ env: event.target.value })}
						/>
					</div>
					<div className="mcd-field">
						<span className="mcd-field-label">{t('editor.windowTitle')}</span>
						<div className="mcd-inline">
							<Switch
								checked={draft.windowTitle}
								label={t('editor.windowTitle')}
								onChange={(next: boolean) => onPatch({ windowTitle: next })}
							/>
							<Tooltip label={t('editor.windowTitleHint')} side="bottom">
								<span className="mcd-hint" aria-label={t('editor.windowTitleHint')}>
									<IconInfoOutlineRegular size={14} />
								</span>
							</Tooltip>
						</div>
					</div>
					{draft.windowTitle ? (
						<div className="mcd-field">
							<label className="mcd-field-label" htmlFor="mcd-window-title">
								{t('editor.windowTitleName')}
							</label>
							<Input
								id="mcd-window-title"
								aria-label={t('editor.windowTitleName')}
								placeholder={t('editor.windowTitlePlaceholder')}
								value={draft.windowTitleName}
								onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
									onPatch({ windowTitleName: event.target.value })
								}
							/>
						</div>
					) : null}
					<div className="mcd-field">
						<span className="mcd-field-label">{t('editor.windowSize')}</span>
						<div className="mcd-inline">
							<Input
								id="mcd-window-width"
								className="mcd-port"
								inputMode="numeric"
								aria-label={t('editor.windowWidth')}
								placeholder={t('editor.windowWidthPlaceholder')}
								value={draft.windowWidth}
								onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
									onPatch({ windowWidth: event.target.value.replace(/[^0-9]/g, '') })
								}
							/>
							<span aria-hidden="true">×</span>
							<Input
								id="mcd-window-height"
								className="mcd-port"
								inputMode="numeric"
								aria-label={t('editor.windowHeight')}
								placeholder={t('editor.windowHeightPlaceholder')}
								value={draft.windowHeight}
								onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
									onPatch({ windowHeight: event.target.value.replace(/[^0-9]/g, '') })
								}
							/>
							<Tooltip label={t('editor.windowSizeHint')} side="bottom">
								<span className="mcd-hint" aria-label={t('editor.windowSizeHint')}>
									<IconInfoOutlineRegular size={14} />
								</span>
							</Tooltip>
						</div>
					</div>
					<div className="mcd-field">
						<span className="mcd-field-label">{t('editor.isolatedDesktop')}</span>
						<div className="mcd-inline">
							<Switch
								checked={draft.isolatedDesktop}
								label={t('editor.isolatedDesktop')}
								onChange={(next: boolean) => onPatch({ isolatedDesktop: next })}
							/>
							<Tooltip label={t('editor.isolatedDesktopHint')} side="bottom">
								<span className="mcd-hint" aria-label={t('editor.isolatedDesktopHint')}>
									<IconInfoOutlineRegular size={14} />
								</span>
							</Tooltip>
						</div>
					</div>
				</div>

				<div className="mcd-section">
					<div className="mcd-section-title">{t('editor.section.debug')}</div>
					<div className="mcd-field">
						<span className="mcd-field-label">{t('editor.debug')}</span>
						<div className="mcd-inline">
							<Switch
								checked={draft.debug}
								label={t('editor.debug')}
								onChange={(next: boolean) => onPatch({ debug: next })}
							/>
							<Tooltip label={t('editor.debugHint')} side="bottom">
								<span className="mcd-hint" aria-label={t('editor.debugHint')}>
									<IconInfoOutlineRegular size={14} />
								</span>
							</Tooltip>
							{draft.debug ? (
								<Input
									className="mcd-port"
									value={draft.jdwpPort}
									inputMode="numeric"
									aria-label={t('editor.port')}
									onChange={(event: React.ChangeEvent<HTMLInputElement>) =>
										onPatch({ jdwpPort: event.target.value.replace(/[^0-9]/g, '') })
									}
								/>
							) : null}
						</div>
					</div>
					<div className="mcd-field">
						<label className="mcd-field-label" htmlFor="mcd-classes" title={t('editor.classesHint')}>
							{t('editor.classes')}
						</label>
						<textarea
							id="mcd-classes"
							className="mcd-textarea mcd-textarea-nowrap"
							rows={3}
							wrap="off"
							aria-label={t('editor.classes')}
							placeholder={t('editor.classesHint')}
							value={draft.classes}
							onChange={(event: React.ChangeEvent<HTMLTextAreaElement>) => onPatch({ classes: event.target.value })}
						/>
					</div>
				</div>

				{error === null ? null : (
					<div className="mcd-error" role="alert">
						{error}
					</div>
				)}
			</div>
		</Modal>
	)
}
