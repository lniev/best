import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { app, BrowserWindow, WebContentsView, type Rectangle } from 'electron'
import type { SidebarBrowserCommand, SidebarBrowserState } from '@best/contracts'
import { browserBounds, browserUrl } from './policy'
import { pickVisibleText } from './pick'
import { createBrowserProfile } from './profile'
import { createBrowserProfileStore } from './workspace-profiles'
import { removeSessionCookieFiles } from './session-cookies'
import { isAbortedNavigationError, networkError } from './network-errors'
import { accountScope, ordinaryPartition, preparePartition, privatePartition } from './partition'
import { createExtensions } from './extensions'
import { BrowserLink } from './harness/cloud-link'
import type { CloudConnection } from '../computer-use/cloud-client'
import { createControl } from './control'
import { createDiagnostics } from './diagnostics'
import { createFeedback } from './feedback'
import { dismissLiveMenu, menuVisible } from './live-menu'
import { createLinkActions, restrictedPreferences } from './link-actions'
import { nextZoom } from './zoom'

const empty: SidebarBrowserState = {
  url: '', title: '', loading: false, canGoBack: false, canGoForward: false,
}
const blocked = '仅支持不含账号密码的 HTTP 或 HTTPS 网页，不能打开 Best 内部地址。'
const prevent = (event: Electron.Event) => event.preventDefault()
type Profile = ReturnType<typeof createBrowserProfile>
type Partition = {
  session: Electron.Session; privateMode: boolean; owners: Set<number>; name: string
  detach: () => void
}
const libraryOps = ['library', 'configure', 'clearHistory', 'clearSiteData', 'download', 'bookmark', 'removeBookmark']
const extensionOps = ['extensions', 'installExtension', 'manageExtension']

export function createSidebarBrowser(
  owner: BrowserWindow,
  appOrigin: string,
  report: (state: SidebarBrowserState) => void,
  account: { api: string; userId: number },
  connection?: CloudConnection,
) {
  const pages = new Map<string | undefined, ReturnType<typeof browserPage>>()
  const partitions = new Map<string, Partition>()
  const profile = createBrowserProfile(account, appOrigin)
  let disposed = false

  function acquire(name: string, privateMode: boolean): Partition {
    const existing = partitions.get(name)
    if (existing) return existing
    const isolated = preparePartition(name)
    const entry: Partition = {
      session: isolated, privateMode, owners: new Set(), detach: () => {}, name,
    }
    isolated.webRequest.onBeforeRequest((details, reply) => {
      if (
        details.url.startsWith('devtools://devtools/') &&
        entry.owners.size > 0 &&
        typeof details.webContentsId === 'number' &&
        !entry.owners.has(details.webContentsId) &&
        details.webContents?.getType() === 'remote' &&
        details.webContents.session === isolated
      ) {
        reply({ cancel: false })
        return
      }
      const main = details.resourceType === 'mainFrame'
      const frame = main || details.resourceType === 'subFrame'
      const owned = details.webContentsId === undefined
        ? !frame && entry.owners.size > 0
        : entry.owners.has(details.webContentsId)
      const allowed = entry.owners.size > 0 && owned && (
        !!browserUrl(details.url, appOrigin, details.resourceType === 'webSocket') ||
        (!frame && /^(data|blob):/.test(details.url))
      )
      const extensionResource = !entry.privateMode && details.url.startsWith('chrome-extension://') &&
        extensions.owns(details.url) && !(frame && owned)
      reply({ cancel: !allowed && !extensionResource })
    })
    entry.detach = profile.attach(isolated, privateMode, (id) => entry.owners.has(id))
    partitions.set(name, entry)
    return entry
  }
  // Mount the ordinary persistent partition now so site data can be cleared
  // even before any page is opened.
  const ordinary = acquire(ordinaryPartition(account), false)
  const scope = accountScope(account)
  const userData = app.getPath('userData')
  const browserProfiles = createBrowserProfileStore(join(userData, `browser-profiles-${scope}.json`))
  const pageProfiles = new Map<string | undefined, string>()
  let maintenance = false
  function filesFor(id: string) {
    const suffix = id === 'default' ? '' : `-${id}`
    return {
      recordFile: join(userData, `browser-cookie-imports-${scope}${suffix}.json`),
      snapshot: join(userData, `browser-session-cookies-${scope}${suffix}.json`),
    }
  }
  function clearProfileFiles(id: string) {
    const files = filesFor(id)
    removeSessionCookieFiles(files.recordFile)
    removeSessionCookieFiles(files.snapshot)
  }
  const diagnostics = createDiagnostics(ordinary.session)
  const feedback = createFeedback(getVisibleGuest)
  const extensions = createExtensions(
    owner, account, ordinary.session,
    () => profile.ready(ordinary.session),
    (s) => profile.ready(s),
  )
  const mounting = new Map<string, { url: string; projectId: string }>()
  const control = createControl(
    (id) => menuVisible(owner, id) ? undefined : getVisibleGuest(id),
    (turn) => selectTarget(turn.task.projectId),
    (id) => !!pages.get(id)?.isCovered() || menuVisible(owner, id),
    (wc) => diagnostics.snapshot(wc.id),
    (id, message) => {
      const target = pages.get(id)
      if (!target || !getVisibleGuest(id)) return
      const snapshot = target.snapshot()
      if (snapshot.privateMode) return
      report({ ...snapshot, pageId: id, notice: message })
    },
    (url) => browserUrl(url, appOrigin),
    {
      list(projectId) {
        const tabs = []
        for (const [id, page] of pages) {
          if (!id || page.partition().privateMode || page.scope() !== projectId) continue
          const { url, title } = page.snapshot()
          if (browserUrl(url, appOrigin)) tabs.push({ id, title, url, visible: page.isVisible() })
        }
        return tabs
      },
      request(agentTab, url) {
        if (disposed || owner.isDestroyed()) throw new Error('工作台已关闭。')
        if (url) mounting.set(agentTab.pageId, { projectId: agentTab.projectId, url })
        report({ ...empty, agentTab })
      },
      cancel(id) { mounting.delete(id) },
      status(pageId, agentActive) {
        const page = pages.get(pageId)
        if (page && !disposed) report({ ...page.snapshot(), pageId, agentActive })
      },
    },
  )
  const sharing = new BrowserLink(connection, control, () => {
    if (disposed) return
    for (const [pageId,page] of pages) {
      if (pageId && !page.partition().privateMode) report({ ...page.snapshot(),pageId,sharedBrowser:sharing.status(page.scope()) })
    }
  })
  const links = createLinkActions({ owner, appOrigin, ordinary, profile })
  let focusedId: string | undefined
  function markFocus(id: string | undefined) {
    if (id) focusedId = id
  }
  function clearFocus(id: string | undefined) {
    if (id && focusedId === id) focusedId = undefined
  }
  // Choose the visible ordinary HTTP(S) page of the turn's project. Split views
  // expose the primary tab and the page the user actually focused/clicked last;
  // Only explicitly scoped visible project pages can be selected.
  function selectTarget(projectId: string): string | undefined {
    const all: { id: string; page: ReturnType<typeof browserPage>; meta: ReturnType<ReturnType<typeof browserPage>['boundsMeta']> }[] = []
    for (const [id, page] of pages) {
      if (!id || !page.isVisible() || page.partition().privateMode) continue
      all.push({ id, page, meta: page.boundsMeta() })
    }
    if (!all.length) return undefined
    // Pages without project metadata (e.g. plain cloud pages) never become
    // targets of another project.
    const mine = all.filter((item) => item.page.scope() === projectId)
    if (!mine.length) return undefined
    const focused = mine.find((item) => item.id === focusedId)
    if (focused) return focused.id
    const primary = mine.find((item) => item.meta.primary)
    if (primary) return primary.id
    const visible = mine.filter((item) => item.page.isVisible())
    return visible.length === 1 ? visible[0].id : undefined
  }

  function pageFor(
    pageId: string | undefined,
    command: SidebarBrowserCommand,
    inheritedProfileId?: string,
  ): ReturnType<typeof browserPage> | undefined {
    const existing = pages.get(pageId)
    if (existing) return existing
    if (command.op !== 'navigate' && command.op !== 'state' && command.op !== 'bounds') return
    const privateMode = 'privateMode' in command && command.privateMode === true
    const savedId = !privateMode && pageId ? profile.restoredProfileId(pageId) : undefined
    const restoredId = savedId && browserProfiles.list().some(item => item.id === savedId) ? savedId : undefined
    const profileId = privateMode ? undefined : (inheritedProfileId ?? restoredId ?? browserProfiles.activeId())
    if (maintenance && profileId) return
    const part = acquire(
      privateMode ? privatePartition(randomUUID()) : ordinaryPartition(account, profileId),
      privateMode,
    )
    const current = browserPage(owner, appOrigin, profile, pageId, part, (state) => {
      if (pages.get(pageId) === current) {
        report(pageId ? { ...state, pageId } : state)
      }
    }, () => {
      if (!part.privateMode || partitions.get(part.name) !== part) return
      partitions.delete(part.name)
      part.detach()
      void part.session.closeAllConnections().catch(() => {}).then(() => part.session.clearData()).catch(() => {})
    }, () => privateMode
      ? Promise.resolve()
      : extensions.start(), {
      diagnostics, feedback, profileId,
      focus: () => markFocus(pageId),
      clearControl: (id?: string) => control.clear(id),
      agentInput: () => control.dispatching(pageId),
      agentPopup: (url: string) => !!pageId && control.popup(pageId,url),
      blur: () => clearFocus(pageId),
      createPopup: (url: string) => {
        if (!pageId || disposed || pages.get(pageId) !== current) return
        const newId = randomUUID()
        const cmd = { op: 'navigate' as const, url, pageId: newId, privateMode }
        const child = pageFor(newId, cmd, profileId)
        if (!child) return
        child.request(cmd)
        report({ ...current.snapshot(), pageId, popupPageId: newId })
      },
    })
    pages.set(pageId, current)
    if (profileId) pageProfiles.set(pageId, profileId)
    return current
  }

  async function request(command: SidebarBrowserCommand): Promise<SidebarBrowserState> {
    const exclusive = ['clearCookies', 'clearSiteData', 'removeBrowserProfile',
      'switchBrowserProfile', 'createBrowserProfile'].includes(command.op)
    if (!exclusive) return dispatch(command)
    if (maintenance) return { ...empty, error: '正在处理浏览器数据，请稍后重试。' }
    maintenance = true
    try {
      return await dispatch(command)
    } finally {
      maintenance = false
    }
  }

  async function dispatch(command: SidebarBrowserCommand): Promise<SidebarBrowserState> {
    const { pageId } = command
    const tagged = (current: SidebarBrowserState) =>
      pageId ? { ...current, pageId } : current
    if (disposed || owner.isDestroyed()) return tagged(empty)
    if(command.op==='browserScope'){
      sharing.changeScope(command.scope)
      return empty
    }
    if(command.op==='shareBrowser'){
      const target=pages.get(command.pageId)
      const scope=target?.scope()
      if(!scope || !target || target.partition().privateMode || !getVisibleGuest(command.pageId)) throw new Error('请先打开普通网页。')
      if(command.enabled)sharing.connect(scope)
      else sharing.close()
      return tagged({...target.snapshot(),sharedBrowser:sharing.status(scope)})
    }
    if (command.op === 'mountAgentTab') {
      const pending = mounting.get(command.pageId)
      if (!pending || pending.projectId !== command.projectId) throw new Error('本轮网页请求已失效。')
      mounting.delete(command.pageId)
      const cmd = { op: 'navigate' as const, pageId: command.pageId, url: pending.url }
      const page = pageFor(cmd.pageId, cmd)
      if (!page || page.partition().privateMode || page.snapshot().url) throw new Error('无法创建网页。')
      const state = page.request(cmd)
      report({ ...state, pageId: cmd.pageId })
      return tagged(state)
    }
    if (command.op === 'takeover') {
      control.takeover(command.pageId)
      return tagged(pages.get(command.pageId)?.snapshot() ?? empty)
    }
    if (command.op === 'coverFrame') {
      // Never creates a page, changes bounds, persists or broadcasts. One-shot frame only.
      // Source: Orca src/main/browser/guest-lifecycle/devtools/browser-guest-devtools-dock.ts (MIT), see desktop/third-party/orca-LICENSE.txt.
      const target = pages.get(command.pageId)
      if (!target || !target.isInteractive()) return tagged(empty)
      const frame = await target.coverFrame()
      // Only the coverFrame reply may carry the image, and only for the same visible page.
      if (disposed || owner.isDestroyed()) return tagged(empty)
      if (pages.get(command.pageId) !== target || !target.isVisible() || !frame) return tagged(empty)
      return { ...empty, pageId: command.pageId, coverFrame: frame }
    }
    if (command.op === 'prepareReview') {
      try {
        feedback.prepare(command)
        const current = pages.get(command.pageId)?.snapshot() ?? empty
        return tagged(current)
      } catch (error) {
        const message = (error instanceof Error ? error.message : '').slice(0, 512) || '无法开始验证。'
        const code = (error as { code?: unknown })?.code
        return { ...empty, pageId: command.pageId, error: message, errorCode: typeof code === 'string' && code ? code.slice(0, 128) : 'FEEDBACK_ERROR' }
      }
    }
    if (command.op === 'openLink') {
      await links.handle(command)
      return empty
    }
    if (
      command.op === 'browserProfiles' || command.op === 'createBrowserProfile' ||
      command.op === 'switchBrowserProfile' || command.op === 'removeBrowserProfile'
    ) {
      try {
        if (command.op === 'createBrowserProfile') browserProfiles.create(command.name)
        if (command.op === 'switchBrowserProfile') browserProfiles.switch(command.profileId)
        if (command.op === 'removeBrowserProfile') {
          if ([...pageProfiles.values()].includes(command.profileId)) {
            return tagged({
              ...empty,
              error: '请先关闭正在使用该配置的页面，再删除配置。',
              errorCode: 'PROFILE_IN_USE',
            })
          }
          const id = browserProfiles.assertRemovable(command.profileId).id
          const name = ordinaryPartition(account, id)
          const entry = partitions.get(name)
          const isolated = entry?.session ?? preparePartition(name)
          await isolated.closeAllConnections()
          await isolated.clearData()
          clearProfileFiles(id)
          profile.forgetProfile(id)
          browserProfiles.remove(id)
          partitions.delete(name)
          entry?.detach()
        }
        return tagged({
          ...empty,
          browserProfiles: browserProfiles.list(),
          browserProfileId: browserProfiles.activeId(),
        })
      } catch (error) {
        return tagged({
          ...empty,
          error: (error instanceof Error ? error.message : '浏览器配置操作失败。').slice(0, 512),
          errorCode: 'PROFILE_ERROR',
          browserProfiles: browserProfiles.list(),
          browserProfileId: browserProfiles.activeId(),
        })
      }
    }
    if (command.op === 'clearCookies' || command.op === 'clearSiteData') {
      const profiles = browserProfiles.list()
      try {
        for (const item of profiles) acquire(ordinaryPartition(account, item.id), false)
        const cleared = command.op === 'clearCookies'
          ? await Promise.allSettled([...partitions.values()].map(entry =>
              entry.session.clearStorageData({ storages: ['cookies'] })))
          : await Promise.allSettled([profile.command(command)])
        const removed = await Promise.allSettled(profiles.map(async item => clearProfileFiles(item.id)))
        if ([...cleared, ...removed].some(result => result.status === 'rejected'))
          throw new Error('站点数据或本地副本未完整清除，请重试。')
        return tagged({ ...empty, library: await profile.command({ op: 'library' }) })
      } catch {
        return tagged({ ...empty, error: '站点数据或本地副本未完整清除，请重试。', errorCode: 'COOKIE_CLEAR_ERROR' })
      }
    }
    const page = pageFor(pageId, command)
    if ((command.op === 'close' || command.op === 'dispose') && pageId) feedback.clear(pageId)
    if (command.op === 'diagnostics') {
      const base = page?.snapshot() ?? empty
      if (!pageId || !page || page.partition().privateMode) return tagged(base)
      try {
        const view = page.visibleView()
        const info = view && !view.webContents.isDestroyed() ? diagnostics.snapshot(view.webContents.id) : undefined
        return tagged({ ...base, diagnostics: info })
      } catch {
        return tagged(base)
      }
    }
    if (command.op === 'clearDiagnostics') {
      const base = page?.snapshot() ?? empty
      if (pageId && page && !page.partition().privateMode) {
        const view = page.visibleView()
        const wc = view && !view.webContents.isDestroyed() ? view.webContents : undefined
        if (wc) diagnostics.clear(wc.id)
      }
      return tagged(base)
    }
    if (command.op === 'verifyFeedback') {
      const base = page?.snapshot() ?? empty
      try {
        const result = await feedback.verify(command.pageId, command.id)
        if (disposed || owner.isDestroyed()) return tagged(empty)
        return tagged({ ...base, feedbackResult: result })
      } catch (error) {
        const message = (error instanceof Error ? error.message : '').slice(0, 512) || '验证失败，请重试。'
        const code = (error as { code?: unknown })?.code
        return tagged({ ...base, error: message, errorCode: typeof code === 'string' && code ? code.slice(0, 128) : 'FEEDBACK_ERROR' })
      }
    }
    if (command.op === 'dispose') {
      pages.delete(pageId)
      pageProfiles.delete(pageId)
      page?.dispose()
      if(page && ![...pages.values()].some(other=>!other.partition().privateMode && other.scope()===page.scope())) {
        if(sharing.status(page.scope())?.phase!=='off')sharing.close()
      }
      return tagged(empty)
    }
    if (extensionOps.includes(command.op)) {
      const base = page?.snapshot() ?? empty
      try {
        const list = await extensions.command(command)
        if (disposed || owner.isDestroyed()) return tagged(empty)
        return tagged({ ...base, extensions: list })
      } catch (error) {
        const message = (error instanceof Error ? error.message : '').slice(0, 512) || '扩展操作失败，请重试。'
        return tagged({ ...base, error: message, errorCode: 'EXTENSION_ERROR' })
      }
    }
    if (libraryOps.includes(command.op)) {
      const base = page?.snapshot() ?? empty
      try {
        const active = command.op === 'bookmark' ? page?.active() : undefined
        const library = await profile.command(command, active)
        if (disposed || owner.isDestroyed()) return tagged(empty)
        return tagged({ ...base, library })
      } catch (error) {
        const message = (error instanceof Error ? error.message : '').slice(0, 512) || '操作失败，请重试。'
        return tagged({ ...base, error: message, errorCode: 'LIBRARY_ERROR' })
      }
    }
    if (page) {
      const prior=page.scope()
      const state=page.request(command)
      const sharedBrowser=sharing.status(page.scope())
      if (pageId && command.op==='bounds' && prior!==page.scope() && sharedBrowser?.phase!=='off')
        report({...state,pageId,sharedBrowser})
      if (command.op==='close' && sharedBrowser?.phase!=='off' &&
        ![...pages.values()].some(other=>other.scope()===page.scope() && other.snapshot().url && !other.partition().privateMode))
        sharing.close()
      return tagged({...state,sharedBrowser:sharing.status(page.scope())})
    }
    return tagged(empty)
  }
  function layout() {
    for (const page of pages.values()) page.layout()
  }
  function dispose() {
    if (disposed) return
    disposed = true
    links.dispose()
    sharing.close()
    control.clear()
    mounting.clear()
    diagnostics.dispose()
    feedback.clear()
    extensions.dispose()
    owner.off('resize', layout)
    owner.off('closed', dispose)
    focusedId = undefined
    for (const page of pages.values()) {
      page.close()
    }
    pages.clear()
    pageProfiles.clear()
    for (const entry of partitions.values()) {
      entry.detach()
      if (entry.privateMode) {
        void entry.session.closeAllConnections().catch(() => {}).then(() => entry.session.clearData()).catch(() => {})
      }
    }
    partitions.clear()
    // Saved ordinary addresses stay on disk for the next launch.
    profile.dispose()
  }
  // Restricted read-only hook for main-process extensions: on-screen guest only.
  function getVisibleGuest(pageId: string) {
    if (disposed || owner.isDestroyed()) return
    const target = pages.get(pageId)
    if (!target) return
    const snapshot = target.snapshot()
    if (target.partition().privateMode || snapshot.loading || snapshot.error) return
    const view = target.visibleView()
    if (!view || view.webContents.isDestroyed()) return
    return view.webContents
  }
  owner.on('resize', layout)
  owner.once('closed', dispose)
  return { request, dispose, getVisibleGuest, bindBrowser: control.bind, bindReview: feedback.bind }
}

function browserPage(
  owner: BrowserWindow,
  appOrigin: string,
  profile: Profile,
  pageId: string | undefined,
  part: Partition,
  report: (state: SidebarBrowserState) => void,
  onPrivateEmpty: () => void,
  beforeNavigate: () => Promise<void>,
  hooks: {
    profileId?: string
    diagnostics: ReturnType<typeof createDiagnostics>
    feedback: ReturnType<typeof createFeedback>
    focus?: () => void
    blur?: () => void
    clearControl?: (pageId?: string) => void
    agentInput(): boolean
    agentPopup(url: string): boolean
    createPopup: (url: string) => void
  },
) {
  const isolated = part.session
  const privateMode = part.privateMode
  let page: WebContentsView | undefined
  let rect: Rectangle | undefined
  let state: SidebarBrowserState = privateMode ? { ...empty, privateMode: true } : empty
  let navigation = 0
  let frameRevision = 0
  let pickGeneration = 0
  let feedbackGeneration = 0
  let pressed = false
  let reading = false
  let guestId = -1
  let feedbackHolding = false
  let attachedWcId: number | undefined
  let watchId: number | undefined
  let committed: { url: string; title: string } | undefined
  let restored = false
  const children = new Set<Electron.BrowserWindow>()
  // 关闭子窗（如 OAuth 弹窗）时立即释放其 owner，避免关闭后残留 part.owners。
  function destroyChildren() {
    for (const child of [...children]) {
      const cid = child.webContents?.id
      if (typeof cid === 'number') part.owners.delete(cid)
      if (!child.isDestroyed()) child.destroy()
    }
    children.clear()
  }
  const pageChildren = new WeakMap<WebContentsView, () => void>()
  // Temporary cover used while the renderer paints a captured frame before hiding.
  let covered = false
  let boundsProjectId: string | undefined
  let boundsPrimary = false
  let scope:string|undefined
  // 最近一次真实用户动作（native mouseDown / Enter / Space）
  let lastUserAction = 0
  function markUserAction() {
    if (!hooks.agentInput()) lastUserAction = Date.now()
  }
  function recentUserAction() {
    return lastUserAction > 0 && Date.now() - lastUserAction <= 1200
  }

  function endPick(pickedText?: string, announce = true) {
    if (!state.picking) return
    pickGeneration++
    pressed = reading = false
    state = { ...state, picking: false }
    // Selected text is a one-shot event. Never cache it in the page snapshot.
    if (announce) report(pickedText === undefined ? state : { ...state, pickedText })
  }

  function endFeedback() {
    if (!state.feedbackPicking && !feedbackHolding && !state.feedbackPicking) {
      // nothing active; still invalidate generation to drop late captures
      feedbackGeneration++
      return
    }
    feedbackGeneration++
    feedbackHolding = false
    pressed = false
    state = { ...state, feedbackPicking: false }
  }

  function layout() {
    if (!page || owner.isDestroyed() || owner.webContents.isDestroyed()) return
    const bounds = rect && browserBounds(rect, owner.getContentSize(), owner.webContents.getZoomFactor())
    if (bounds) page.setBounds(bounds)
    page.setVisible(!!bounds)
    if (!bounds && !covered) hooks.clearControl?.(pageId)
    if (!bounds) endPick()
  }

  function close() {
    const previous = page
    page = undefined
    destroyChildren()
    if (previous) pageChildren.get(previous)?.()
    if (previous && attachedWcId === previous.webContents.id) {
      hooks.diagnostics.clear(previous.webContents.id)
      attachedWcId = undefined
    }
    if (pageId) hooks.feedback.clear(pageId)
    hooks.clearControl?.(pageId)
    hooks.blur?.()
    watchId = undefined
    covered = false
    navigation++
    frameRevision++
    pickGeneration++
    feedbackGeneration++
    feedbackHolding = false
    pressed = reading = false
    committed = undefined
    state = privateMode ? { ...empty, privateMode: true } : empty
    if (!previous) return
    if (!owner.isDestroyed()) owner.contentView.removeChildView(previous)
    const wc = previous.webContents
    const id = wc.id
    part.owners.delete(id)
    if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false })
  }

  function createPage() {
    // No shared renderer session, Best protocol handler or preload.
    const restricted = restrictedPreferences(isolated)
    const view = new WebContentsView({ webPreferences: restricted })
    const wc = view.webContents
    const id = wc.id
    guestId = wc.id
    part.owners.add(id)
    if (!privateMode) {
      hooks.diagnostics.attach(wc)
      attachedWcId = id
    }
    const live = () => page === view && !owner.isDestroyed() && !wc.isDestroyed()
    const interactive = () => live() && view.getVisible() && owner.isFocused() && owner.isVisible() && !owner.isMinimized()
    function update(change: Partial<SidebarBrowserState>) {
      if (!live()) return
      const history = wc.navigationHistory
      state = {
        ...state, ...change, zoom: readZoom(), canGoBack: history.canGoBack(), canGoForward: history.canGoForward(),
      }
      report(state)
    }
    function guard(event: Electron.Event<{ url: string; isMainFrame: boolean }>) {
      const next = (event as unknown as { url: string }).url
      if (live() && browserUrl(next, appOrigin)) return
      event.preventDefault()
      if (event.isMainFrame) update({ loading: false, error: blocked, errorCode: 'ERR_BLOCKED_URL' })
    }
    const allow: Electron.WindowOpenHandlerResponse = {
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: true, parent: BrowserWindow.fromWebContents(owner.webContents) ?? undefined,
        frame: true, width: 520, height: 680, alwaysOnTop: false, webPreferences: restricted,
      },
    }
    wc.on('destroyed', () => { if (page === view) destroyChildren() })
    // 主框架导航（含同文档 / iframe 内导航）时回收仍在打开的子窗（如 OAuth 弹窗）。
    wc.on('will-frame-navigate', (details) => {
      if (!children.size) return
      const frame = (details as unknown as { frame?: Electron.WebFrameMain | null }).frame
      if (!frame || frame === wc.mainFrame) destroyChildren()
    })
    wc.on('did-start-navigation', (e) => { if (e.isMainFrame && !e.isSameDocument) destroyChildren() })
    wc.setWindowOpenHandler((details) => {
      const deny = { action: 'deny' as const }
      if (!details || !live()) return deny
      if (hooks.agentInput()) {
        // An agent link opens a real project tool tab, never an unmanaged window.
        if (!details.postBody && view.getVisible()) hooks.agentPopup(details.url)
        return deny
      }
      if (!interactive() || !recentUserAction()) return deny
      // 普通标签不得重发 POST。
      if (details.postBody) return deny
      const url = browserUrl(details.url, appOrigin)
      if (!url) return deny
      const name = typeof details.frameName === 'string' ? details.frameName.trim() : ''
      const named = !!name && !/^_(blank|self|parent|top|unfencedtop)$/i.test(name)
      const features = String(details.features || '')
      const hasSize = /(?:^|,)\s*width\s*=|(?:^|,)\s*height\s*=/i.test(features)
      if (named || hasSize) {
        lastUserAction = 0
        return allow
      }
      // 单次真实用户动作：消费一次
      lastUserAction = 0
      queueMicrotask(() => {
        if (!live() || owner.isDestroyed() || wc.isDestroyed()) return
        hooks.createPopup(url)
      })
      return deny
    })
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    wc.on('did-create-window', (child) => {
      const cwc = child.webContents
      const cid = cwc.id
      children.add(child)
      part.owners.add(cid)
      const guardChild = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
        const next = (event as unknown as { url: string }).url
        if (browserUrl(next, appOrigin)) return
        event.preventDefault()
      }
      cwc.setWindowOpenHandler(() => ({ action: 'deny' as const }))
      cwc.on('will-attach-webview', prevent)
      cwc.on('will-frame-navigate', guardChild as never)
      cwc.on('will-redirect', guardChild as never)
      const release = () => { children.delete(child); part.owners.delete(cid) }
      child.on('close', release)
      child.on('closed', release)
      cwc.once('destroyed', release)
    })
    wc.on('will-attach-webview', prevent)
    wc.on('content-bounds-updated', prevent)
    wc.on('will-prevent-unload', prevent)
    wc.on('will-navigate', guard as never)
    wc.on('will-frame-navigate', guard as never)
    wc.on('will-redirect', guard as never)
    wc.on('before-input-event', (event, key) => {
      if (key.type !== 'keyDown' || key.isComposing || !interactive() || !wc.isFocused()) return
      // 仅无弹窗遮挡、未处于选取/引用反馈时，真实按键才授予弹窗许可。
      if (!menuVisible(owner, pageId ?? '') && !state.picking && !state.feedbackPicking &&
        (key.key === 'Enter' || key.key === 'Space' || key.code === 'Enter' || key.code === 'Space' || key.code === 'NumpadEnter')) {
        markUserAction()
      }
      if ((state.picking || state.feedbackPicking) && key.key === 'Escape') {
        event.preventDefault()
        if (state.picking) endPick()
        if (state.feedbackPicking || feedbackHolding) {
          endFeedback()
          report(state)
        }
        return
      }
      const command = process.platform === 'darwin' ? key.meta && !key.control : key.control && !key.meta
      if (!command || key.alt) return
      if (key.code === 'KeyR') {
        // Ctrl/⌘R 在原生 wc 处直接 reload，不交给无用户手势的 renderer 二次触发。
        event.preventDefault()
        if (!key.isAutoRepeat && live()) reloadPage(key.shift)
        return
      }
      if (key.code === 'Equal' || key.code === 'NumpadAdd') {
        event.preventDefault()
        if (!key.isAutoRepeat) applyZoom('in')
        return
      }
      if (key.code === 'Minus' || key.code === 'NumpadSubtract') {
        event.preventDefault()
        if (!key.isAutoRepeat) applyZoom('out')
        return
      }
      if (key.code === 'Digit0' || key.code === 'Numpad0') {
        event.preventDefault()
        if (!key.isAutoRepeat) applyZoom('reset')
        return
      }
      if (key.shift) {
        if (key.code !== 'KeyT') return
        event.preventDefault()
        if (key.isAutoRepeat) return
        endPick()
        endFeedback()
        report({ ...state, shortcut: 'reopen' })
        return
      }
      const shortcut = key.code === 'KeyT' ? 'new'
        : key.code === 'KeyW' ? 'close'
          : key.code === 'KeyL' ? 'address'
            : key.code === 'KeyF' ? 'find'
              : key.code === 'KeyH' ? 'history' : undefined
      if (!shortcut) return
      event.preventDefault()
      if (key.isAutoRepeat) return
      endPick()
      endFeedback()
      report({ ...state, shortcut })
    })
    wc.on('before-mouse-event', (event, mouse) => {
      if (mouse.type === 'mouseDown' && dismissLiveMenu(owner)) {
        event.preventDefault()
        return
      }
      if (mouse.type === 'mouseDown') hooks.focus?.()
      // 仅未处于选取/引用反馈、且无菜单遮挡时授予一次弹窗许可。
      if (mouse.type === 'mouseDown' && !state.picking && !state.feedbackPicking && !menuVisible(owner, pageId ?? '')) {
        markUserAction()
      }
      if (state.feedbackPicking) {
        if (mouse.type !== 'mouseDown' && mouse.type !== 'mouseUp') return
        event.preventDefault()
        if (!interactive() || reading || mouse.button !== 'left') return
        if (mouse.type === 'mouseDown') {
          pressed = true
          return
        }
        if (!pressed) return
        pressed = false
        reading = true
        feedbackHolding = true
        const ticket = feedbackGeneration
        const pid = pageId
        const zoom = typeof wc.getZoomFactor === 'function' ? wc.getZoomFactor() : 1
        const finalize = (fb?: SidebarBrowserState['feedback']) => {
          if (ticket !== feedbackGeneration) return
          reading = false
          feedbackHolding = false
          state = { ...state, feedbackPicking: false }
          if (!live() || !pid || !fb) {
            report(state)
            return
          }
          report({ ...state, feedback: fb } as SidebarBrowserState)
        }
        if (!pid) { finalize(); return }
        void hooks.feedback.capture(pid, wc, mouse.x / zoom, mouse.y / zoom)
          .then((fb) => finalize(fb))
          .catch(() => finalize())
        return
      }
      if (!state.picking) return
      if (mouse.type !== 'mouseDown' && mouse.type !== 'mouseUp') return
      event.preventDefault()
      if (!interactive() || reading || mouse.button !== 'left') return
      if (mouse.type === 'mouseDown') {
        pressed = true
        return
      }
      if (!pressed) return
      pressed = false
      reading = true
      const ticket = pickGeneration
      void pickVisibleText(wc, mouse.x, mouse.y).then((text) => {
        if (!live() || ticket !== pickGeneration) return
        endPick(interactive() ? text : undefined)
      })
    })
    wc.on('login', (event, _details, _auth, reply) => {
      event.preventDefault()
      reply()
    })
    wc.on('select-client-certificate', (event, _url, _certificates, reply) => {
      event.preventDefault()
      // As for app's certificate handler, no selection declines the request.
      const decline = reply as (certificate?: Electron.Certificate) => void
      decline()
    })
    wc.on('select-bluetooth-device', (event, _devices, reply) => {
      event.preventDefault()
      reply('')
    })

    wc.on('did-start-navigation', (event) => {
      if (!event.isMainFrame) return
      frameRevision++
      hooks.feedback.clear(pageId)
      watchId = undefined
      if (!live()) return
      covered = false
      endPick()
      if (state.feedbackPicking || feedbackHolding) {
        endFeedback()
        report(state)
      }
      if (state.findResult !== undefined) state = { ...state, findResult: undefined }
      if (event.isSameDocument) return
      if (state.pickedText !== undefined) state = { ...state, pickedText: undefined }
      const url = browserUrl(event.url, appOrigin)
      if (url) update({ url, title: '', loading: true, error: undefined, errorCode: undefined })
    })
    function commit(url: string) {
      if (!live()) return
      covered = false
      hooks.feedback.clear(pageId)
      watchId = undefined
      if (state.findResult !== undefined) state = { ...state, findResult: undefined }
      const destination = browserUrl(url, appOrigin)
      if (destination) {
        committed = { url: destination, title: '' }
        update({ url: destination, error: undefined, errorCode: undefined })
        if (!privateMode) profile.record(pageId, destination, '', hooks.profileId)
      } else {
        close()
        state = privateMode ? { ...empty, privateMode: true, error: blocked } : { ...empty, error: blocked }
        report(state)
      }
    }
    wc.on('did-navigate', (_event, url) => commit(url))
    wc.on('did-navigate-in-page', (_event, url, main) => {
      if (main) commit(url)
    })
    wc.on('page-title-updated', (_event, title) => {
      if (!live()) return
      const safe = title.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').slice(0, 1024)
      update({ title: safe })
      if (!privateMode && committed) {
        committed.title = safe
        profile.record(pageId, committed.url, safe, hooks.profileId)
      }
    })
    wc.on('did-stop-loading', () => update({ loading: false }))
    wc.on('found-in-page', (_event, result) => {
      if (!live() || watchId === undefined || result.requestId !== watchId) return
      const index = Math.max(0, result.activeMatchOrdinal)
      const total = Math.max(0, result.matches)
      update({ findResult: { index, total } })
    })
    wc.on('did-fail-load', (_event, code, reason, url, main) => {
      if (!main || code === -3 || state.error) return
      const target = browserUrl(url, appOrigin)
      update({ url: target ?? state.url, loading: false, ...networkError(code, reason) })
    })
    wc.on('render-process-gone', () => update({
      loading: false, error: '网页已中断，请重新加载。', errorCode: 'ERR_RENDERER_GONE',
    }))
    wc.once('destroyed', () => {
      part.owners.delete(id)
      if (attachedWcId === id) {
        hooks.diagnostics.clear(id)
        attachedWcId = undefined
      }
      if (pageId) hooks.feedback.clear(pageId)
      if (page === view) {
        page = undefined
        pageChildren.get(view)?.()
        if (!owner.isDestroyed()) owner.contentView.removeChildView(view)
        state = privateMode ? { ...empty, privateMode: true, url: state.url, error: '网页已关闭，请重新加载。' }
          : { ...empty, url: state.url, error: '网页已关闭，请重新加载。' }
        report(state)
      }
    })
    view.setVisible(false)
    owner.contentView.addChildView(view)
    page = view
    state = { ...state, zoom: readZoom() }
    pageChildren.set(view, destroyChildren)
    layout()
    return view
  }

  function load(url: string) {
    const view = page
    if (!view) return
    const attempt = ++navigation
    state = { ...state, url, title: '', loading: true, error: undefined, errorCode: undefined }
    void profile.ready(view.webContents.session).then(async () => {
      if (attempt !== navigation || page !== view || view.webContents.isDestroyed() || owner.isDestroyed()) return
      await beforeNavigate().catch(() => {})
      if (attempt !== navigation || page !== view || view.webContents.isDestroyed() || owner.isDestroyed() || state.error) return
      return view.webContents.loadURL(url)
    }).catch((error: unknown) => {
      if (attempt !== navigation || page !== view || state.error || owner.isDestroyed()) return
      if (isAbortedNavigationError(error)) return
      const err = networkError(
        typeof (error as { errno?: unknown }).errno === 'number' ? (error as { errno: number }).errno : 0,
        error instanceof Error ? error.message.match(/ERR_[A-Z0-9_]+/)?.[0] : undefined,
      )
      state = { ...state, loading: false, ...err }
      report(state)
    })
  }

  function navigate(raw: string) {
    const url = browserUrl(raw, appOrigin)
    if (!url) {
      state = { ...state, loading: false, error: blocked }
      return
    }
    if (!page) {
      createPage()
    }
    load(url)
  }

  function reloadPage(hard: boolean) {
    if (pageId) hooks.feedback.clear(pageId)
    watchId = undefined
    if (state.findResult !== undefined) state = { ...state, findResult: undefined }
    if (state.error && state.url) navigate(state.url)
    else if (page) {
      if (hard && typeof page.webContents.reloadIgnoringCache === 'function') page.webContents.reloadIgnoringCache()
      else page.webContents.reload()
    }
  }

  function readZoom() {
    if (!page || page.webContents.isDestroyed()) return state.zoom ?? 1
    try {
      const factor = typeof page.webContents.getZoomFactor === 'function' ? page.webContents.getZoomFactor() : 1
      return Number.isFinite(factor) && factor >= 0.25 && factor <= 5 ? factor : state.zoom ?? 1
    } catch {
      return state.zoom ?? 1
    }
  }

  function applyZoom(direction: 'in' | 'out' | 'reset') {
    if (!page || page.webContents.isDestroyed() || !state.url || state.error) return
    const next = nextZoom(readZoom(), direction)
    if (typeof page.webContents.setZoomFactor === 'function') page.webContents.setZoomFactor(next)
    state = { ...state, zoom: next }
    report(state)
  }

  function restoreSaved() {
    if (privateMode || !pageId || restored) return
    restored = true
    // Only the address the main process saved for this tab can be restored.
    const saved = profile.restored(pageId, hooks.profileId)
    const url = saved && browserUrl(saved, appOrigin)
    if (!url) return
    if (!page) {
      createPage()
    }
    load(url)
  }

  function visible() {
    if (!page || owner.isDestroyed() || owner.webContents.isDestroyed() || page.webContents.isDestroyed()) return false
    if (!page.getVisible() || covered || !rect) return false
    if (!browserBounds(rect, owner.getContentSize(), owner.webContents.getZoomFactor())) return false
    return page.webContents.getURL() === state.url
  }

  function interactive() {
    return visible() && page!.getVisible() && owner.isFocused() && owner.isVisible() && !owner.isMinimized()
  }

  // One frame of the currently visible guest, at most 1920 wide, JPEG. Never throws details.
  async function coverFrame(): Promise<string | undefined> {
    if (!interactive() || !page) return undefined
    const view = page
    const wc = view.webContents
    const url = wc.getURL()
    const revision = frameRevision
    if (!url || state.error || state.url !== url || committed?.url !== url) return undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const image = await Promise.race([
        wc.capturePage(),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 500) }),
      ])
      if (!image || image.isEmpty()) return undefined
      if (!interactive() || page !== view || wc.isDestroyed() || owner.isDestroyed()) return undefined
      if (frameRevision !== revision || wc.getURL() !== url || state.url !== url || committed?.url !== url || state.error) return undefined
      const { width, height } = image.getSize()
      const target = width > 1920 ? image.resize({ width: 1920, height: Math.max(1, Math.round(height * 1920 / width)) }) : image
      let quality = 85
      const t = target.getSize()
      if (t.width <= 0 || t.height <= 0) return undefined
      for (;;) {
        const jpeg = target.toJPEG(quality)
        if (!jpeg.length) return undefined
        const data = `data:image/jpeg;base64,${jpeg.toString('base64')}`
        if (data.length <= 4 * 1024 * 1024) {
          if (frameRevision !== revision || !interactive() || wc.getURL() !== url || state.url !== url || committed?.url !== url || state.error) return undefined
          return data
        }
        if (quality <= 40) return undefined
        quality = Math.max(40, quality - 15)
      }
    } catch {
      return undefined
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function request(command: SidebarBrowserCommand): SidebarBrowserState {
    // Commands already return the new state. An intermediate event could
    // otherwise replace the renderer's more recent navigation response.
    if (!['bounds', 'state', 'hide', 'library', 'pick', 'cancelPick', 'feedback', 'cancelFeedback', 'find', 'zoom'].includes(command.op)) {
      endPick(undefined, false)
      endFeedback()
    }
    switch (command.op) {
      case 'state':
        if (command.restoreId === pageId && !page) restoreSaved()
        break
      case 'pick':
        if (page?.getVisible() && state.url && !state.error && !state.loading) {
          state = { ...state, picking: true }
          page.webContents.focus()
        }
        break
      case 'cancelPick':
        endPick()
        break
      case 'feedback':
        if (
          !privateMode && page?.getVisible() && state.url && !state.error && !state.loading &&
          interactive() && pageId
        ) {
          endPick(undefined, false)
          feedbackGeneration++
          feedbackHolding = false
          pressed = reading = false
          state = { ...state, feedbackPicking: true }
          page.webContents.focus()
        }
        break
      case 'cancelFeedback':
        endFeedback()
        break
      case 'find': {
        const query = command.query.trim()
        if (!query) {
          watchId = undefined
          if (page && !page.webContents.isDestroyed()) page.webContents.stopFindInPage('clearSelection')
          state = { ...state, findResult: undefined }
          report(state)
          break
        }
        if (page && !page.webContents.isDestroyed()) {
          const wcFind = page.webContents
          let requestId: number | undefined
          try {
            // findNext=true 开启新的查找会话；findNext=false 为同会话的下一处/上一处。
            requestId = wcFind.findInPage(query, { forward: command.forward, findNext: !command.next })
          } catch {
            watchId = undefined
          }
          watchId = typeof requestId === 'number' ? requestId : undefined
        }
        break
      }
      case 'close':
        if (!privateMode && pageId) profile.forget(pageId)
        navigation++
        if (pageId) hooks.feedback.clear(pageId)
        close()
        break
      case 'bounds':
        if (boundsProjectId !== undefined && boundsProjectId !== command.projectId) hooks.clearControl?.(pageId)
        rect = command
        boundsProjectId = command.projectId
        scope = command.projectId ?? 'cloud'
        boundsPrimary = command.primary === true
        frameRevision++
        covered = false
        layout()
        break
      case 'hide':
        frameRevision++
        covered = command.covered === true
        rect = undefined
        if (command.covered !== true) hooks.blur?.()
        layout()
        break
      case 'navigate':
        navigate(command.url)
        break
      case 'reload':
        reloadPage(false)
        break
      case 'hardReload':
        reloadPage(true)
        break
      case 'zoom':
        applyZoom(command.direction)
        break
      case 'stop': {
        navigation++
        page?.webContents.stop()
        const current = page && browserUrl(page.webContents.getURL(), appOrigin)
        state = { ...state, loading: false, url: current ?? state.url }
        break
      }
      case 'back':
      case 'forward': {
        const history = page?.webContents.navigationHistory
        if (command.op === 'back' && history?.canGoBack()) history.goBack()
        if (command.op === 'forward' && history?.canGoForward()) history.goForward()
        break
      }
      case 'devTools':
        if (page && !page.webContents.isDestroyed()) page.webContents.openDevTools({ mode: 'detach' })
        break
    }
    return state
  }

  function dispose() {
    if (pageId) hooks.feedback.clear(pageId)
    hooks.clearControl?.(pageId)
    hooks.blur?.()
    if (page && attachedWcId === page.webContents.id) {
      hooks.diagnostics.clear(attachedWcId)
      attachedWcId = undefined
    }
    close()
    if (privateMode) onPrivateEmpty()
  }

  return {
    request, layout, close, dispose,
    cancelPending: () => { navigation++ },
    visibleView: () => page && page.getVisible() && !owner.isDestroyed() ? page : undefined,
    coverFrame,
    isInteractive: interactive,
    isVisible: visible,
    isCovered: () => covered,
    partition: () => part,
    guestId: () => guestId,
    scope: () => scope,
    boundsMeta: () => ({ projectId: boundsProjectId, primary: boundsPrimary, hasProject: boundsProjectId !== undefined }),
    active: () => committed && !privateMode && !state.loading && !state.error
      ? { url: committed.url, title: committed.title } : undefined,
    snapshot: () => ({ ...state, zoom: readZoom() }),
  }
}
