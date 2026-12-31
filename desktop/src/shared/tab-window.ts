import type { SidebarBrowserCommand, SidebarBrowserState } from '@best/contracts'

export type TabWindowState = {
  activeId: string
  /** Absent until the trusted owner has reported its appearance. */
  light?: boolean
  tabs: { id: string; title: string; privateMode?: true }[]
  canReopen: boolean
  platform: string
}

export type TabAction = 'new' | 'private' | 'select' | 'close' | 'reopen' | 'dock' |
  'drag' | 'drop' | 'cancel' | 'settings' | 'quote' | 'review' | 'share'

// The toolbar is scoped to its own pages. It cannot ask the workbench to
// look up a different page, project, profile, or agent by a supplied ID.
const pageOps = new Set<SidebarBrowserCommand['op']>([
  'state', 'bounds', 'hide', 'coverFrame', 'navigate', 'back', 'forward', 'reload', 'hardReload',
  'stop', 'zoom', 'find', 'devTools', 'openInBrowser',
])
const ordinaryOps = new Set<SidebarBrowserCommand['op']>([
  'bookmark', 'removeBookmark', 'library', 'clearHistory', 'download', 'browserChoices', 'forgetBrowser',
  'diagnostics', 'clearDiagnostics', 'extensions', 'installExtension', 'manageExtension',
  'cookieImportStatus', 'cookieSources', 'cookieSourceSites', 'cookieImport', 'cookieImportFile',
  'cookieRefresh', 'cookieImportCancel', 'configure',
])

export function supportsTabCommand(op: SidebarBrowserCommand['op'], privateMode = false) {
  return pageOps.has(op) || (!privateMode && ordinaryOps.has(op))
}

// Isolated window chrome. No login, filesystem, task or general-purpose IPC.
export type TabWindowBridge = {
  start(): Promise<TabWindowState>
  ready(): void
  onTabs(cb: (state: TabWindowState) => void): () => void
  browser(command: SidebarBrowserCommand): Promise<SidebarBrowserState>
  onBrowser(cb: (state: SidebarBrowserState) => void, pageId?: string): () => void
  action(op: TabAction, pageId?: string): void
}

declare global {
  interface Window {
    everonTab?: TabWindowBridge
  }
}
