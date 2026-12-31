import type { BrowserWindow } from 'electron'
import type { SidebarBrowserCommand, SidebarBrowserState } from '@best/contracts'
import { supportsTabCommand, type TabAction, type TabWindowState } from '../../shared/tab-window'
import { createTabWindow } from './tab-window'
import { dismissLiveMenu } from './live-menu'

type WindowEvent = NonNullable<SidebarBrowserState['tabWindow']>
type Intent = WindowEvent['intent']
type Source = { privateMode: boolean; profileId?: string }

export type WindowPage = Source & {
  id: string
  snapshot(): SidebarBrowserState
  enter(host: DetachedTabs, scope: string): void
  hide(): void
  layout(): void
  navigate(url: string): void
  dock(intent?: Intent): void
  close(): void
  dragging(value: boolean): void
  settings(): void
}

type Actions = {
  create(source: Source): WindowPage | undefined
  command(command: SidebarBrowserCommand, tabs: DetachedTabs): Promise<SidebarBrowserState>
}

export class DetachedTabs {
  private readonly tabs = new Map<string, WindowPage>()
  private readonly closed: { url: string; profileId?: string }[] = []
  private readonly shell: ReturnType<typeof createTabWindow>
  private activeId = ''
  private disposed = false

  constructor(owner: BrowserWindow, private readonly scope: string, private readonly actions: Actions, drag: boolean) {
    this.shell = createTabWindow(owner, {
      state: () => this.state(),
      command: command => this.command(command),
      action: (op, id) => this.action(op, id),
      dockAll: () => {
        for (const page of [...this.tabs.values()]) page.dock()
      },
      closeAll: () => {
        for (const page of [...this.tabs.values()]) page.close()
      },
      dragging: (value, id) => this.tabs.get(id)?.dragging(value),
      resize: () => this.tabs.get(this.activeId)?.layout(),
    }, drag)
  }

  get window() { return this.shell.window }

  active(id?: string) {
    return !this.disposed && !!id && id === this.activeId && this.tabs.has(id)
  }

  private state(): TabWindowState {
    return {
      activeId: this.activeId,
      platform: process.platform,
      canReopen: this.closed.length > 0,
      tabs: [...this.tabs.values()].map(page => {
        const { title, url } = page.snapshot()
        return {
          id: page.id, title: title || url || (page.privateMode ? '无痕浏览' : '新标签页'),
          ...(page.privateMode && { privateMode: true as const }),
        }
      }),
    }
  }

  start(first: WindowPage) {
    try {
      // Loading is asynchronous. The shell stays hidden until its renderer
      // requests the tab list and acknowledges the first render.
      this.shell.show()
      first.enter(this, this.scope)
      this.tabs.set(first.id, first)
      this.activeId = first.id
    } catch (error) {
      this.destroy()
      throw error
    }
  }

  open(source: Source, url?: string) {
    if (this.disposed) return false
    let page: WindowPage | undefined
    try {
      page = this.actions.create(source)
      if (!page) return false
      page.enter(this, this.scope)
      this.tabs.set(page.id, page)
      this.select(page.id)
      if (url) page.navigate(url)
      return true
    } catch {
      page?.close()
      return false
    }
  }

  cycle(backwards: boolean) {
    const ids = [...this.tabs.keys()]
    if (ids.length < 2) return
    this.select(ids[(ids.indexOf(this.activeId) + (backwards ? -1 : 1) + ids.length) % ids.length])
  }

  private select(id: string) {
    if (id === this.activeId || !this.tabs.has(id)) return
    dismissLiveMenu(this.window)
    this.tabs.get(this.activeId)?.hide()
    this.activeId = id
    this.shell.tabsChanged()
  }

  private async command(command: SidebarBrowserCommand) {
    const id = command.pageId
    const page = id && this.tabs.get(id)
    if (!page || !this.active(id) || !supportsTabCommand(command.op, page.privateMode))
      throw new Error('当前标签不支持此操作')
    if (command.op === 'state' && command.restoreId && command.restoreId !== id)
      throw new Error('标签已变化')
    if (command.op === 'bounds' && command.projectId && command.projectId !== this.scope)
      throw new Error('标签已切换项目')
    if ('privateMode' in command && command.privateMode && !page.privateMode)
      throw new Error('标签模式不匹配')
    const result = await this.actions.command(command, this)
    if (!this.active(id)) throw new Error('标签已切换')
    return result
  }

  action(op: TabAction, id = this.activeId) {
    const page = this.tabs.get(id)
    if (this.disposed || !page) return
    switch (op) {
      case 'select':
        this.select(id)
        break
      case 'new':
      case 'private':
        this.open({ privateMode: op === 'private', profileId: op === 'new' ? page.profileId : undefined })
        break
      case 'reopen': {
        const last = this.closed.pop()
        if (last && !this.open({ privateMode: false, profileId: last.profileId }, last.url))
          this.closed.push(last)
        break
      }
      case 'close': {
        const url = page.snapshot().url
        if (!page.privateMode && url) {
          this.closed.push({ url, profileId: page.profileId })
          if (this.closed.length > 10) this.closed.shift()
        }
        page.close()
        break
      }
      case 'dock':
        page.dock()
        break
      case 'settings':
        if (this.active(id)) page.settings()
        break
      case 'share':
      case 'quote':
      case 'review':
        if (this.active(id) && (op === 'quote' || !page.privateMode)) page.dock(op)
        break
    }
  }

  update(id: string, state: SidebarBrowserState) {
    if (this.disposed || !this.tabs.has(id)) return
    this.shell.tabsChanged()
    if (this.active(id)) this.shell.update({ ...state, pageId: id })
  }

  release(id: string) {
    const ids = [...this.tabs.keys()]
    if (!this.tabs.delete(id)) return
    if (!this.tabs.size) return this.destroy()
    if (id === this.activeId) {
      this.activeId = ids[ids.indexOf(id) + 1] ?? ids[ids.indexOf(id) - 1]
    }
    this.shell.tabsChanged()
  }

  private destroy() {
    if (this.disposed) return
    this.disposed = true
    this.closed.length = 0
    this.shell.destroy()
  }
}
