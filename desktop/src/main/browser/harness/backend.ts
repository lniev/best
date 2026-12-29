import type { AgentTurn } from '@best/agent-core'
import type { SidebarBrowserState } from '@best/contracts'

// Provider boundary. An external Chrome provider can own browser targets and
// its own CDP transport without exporting raw sessions to a model.
export type BrowserTurn = Pick<AgentTurn, 'active' | 'signal' | 'emit' | 'model' | 'approve' | 'fileEdit'> & {
  recordImages?: AgentTurn['recordImages']
  task: Pick<AgentTurn['task'], 'projectId' | 'permission'>
  root?: string
  remote?: boolean
  stopBrowser?(): void
}
export type BrowserBinding = NonNullable<AgentTurn['browser']>
export interface BrowserBackend {
  readonly kind: 'embedded' | 'chrome'
  bind(turn: BrowserTurn): BrowserBinding | undefined
  clear(pageId?: string): void
}
export type TabIntent = NonNullable<SidebarBrowserState['agentTab']>
export interface BrowserTabs {
  list(projectId: string): { id: string; url: string; title: string; visible: boolean }[]
  request(intent: TabIntent, url?: string): void
  cancel(id: string): void
  status(id: string, active: boolean): void
}

export interface PageProtocol {
  send<T = unknown>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>
  dispose(): void
}
export class BrowserError extends Error {}
