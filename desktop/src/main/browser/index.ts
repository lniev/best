import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, WebContentsView, type Rectangle } from 'electron'
import type { SidebarBrowserCommand, SidebarBrowserState } from '@best/contracts'
import { browserBounds, browserUrl } from './policy'
import { availableBrowsers, openInBrowser } from './external-browsers'
import { pickVisibleText } from './pick'
import { createBrowserProfile } from './profile'
import { createBrowserProfileStore } from './workspace-profiles'
import { isAbortedNavigationError, networkError } from './network-errors'
import { accountScope, ordinaryPartition, preparePartition, privatePartition } from './partition'
import { createExtensions } from './extensions'
import { BrowserLink } from './harness/cloud-link'
import { BrowserError } from './harness/backend'
import type { CloudConnection } from '../computer-use/cloud-client'
import { createControl } from './control'
import { createDiagnostics } from './diagnostics'
import { createFeedback } from './feedback'
import { dismissLiveMenu, menuVisible } from './live-menu'
import { createLinkActions, restrictedPreferences } from './link-actions'
import { DetachedTabs, type WindowPage } from './detached-tabs'
import { nextZoom } from './zoom'
import { browserImportApproval } from '../permissions/session'
import { createCookieRecordStore } from './cookie-import/records'
import { createCookieImportService, type CookieOperation, type CookieImportOutcome } from './cookie-import/service'
import { createCookieJar } from './cookie-import/writer'
import { siteOfHost } from './cookie-import/sites'
import { resolveCookieSource } from './cookie-import/sources'
import {
  findChromiumExtensions, readChromiumHistory, readChromiumPasswords, readFirefoxHistory,
} from './cookie-import/browser-data'
import { createSessionCookieStore, removeSessionCookieFiles } from './session-cookies'
import { CookieImportError } from './cookie-import/types'
import { createBrowserPasswordVault } from './browser-passwords'

const empty: SidebarBrowserState = {
  url: '', title: '', loading: false, canGoBack: false, canGoForward: false,
}
const blocked = '仅支持不含账号密码的 HTTP 或 HTTPS 网页，不能打开 Everon 内部地址。'
const LOGIN_FORM_SCRIPT = `(() => {
  const fields = document.querySelectorAll('input[type="password"]');
  for (const field of fields) {
    const style = getComputedStyle(field);
    const rect = field.getBoundingClientRect();
    if (style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0) return true;
  }
  return false;
})()`
const prevent = (event: Electron.Event) => event.preventDefault()
type Profile = ReturnType<typeof createBrowserProfile>
type TabWindowEvent = NonNullable<SidebarBrowserState['tabWindow']>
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
  let userData: string
  try { userData = app.getPath('userData') } catch { userData = tmpdir() }
  const browserProfiles = createBrowserProfileStore(join(userData, `browser-profiles-${scope}.json`))
  const browserPasswords = createBrowserPasswordVault({
    file: join(userData, `browser-passwords-${scope}.json`),
  })
  type BrowserContext = {
    id: string
    name: string
    cookieImports: ReturnType<typeof createCookieImportService>
    sessionCookies: ReturnType<typeof createSessionCookieStore>
  }
  const contexts = new Map<string, BrowserContext>()
  const pageProfiles = new Map<string | undefined, string>()
  let maintenance = false
  let generation = 0
  const pending = new Map<string, { id: string; abort: AbortController; writing: boolean }>()
  function filesFor(id: string) {
    const suffix = id === 'default' ? '' : `-${id}`
    return {
      recordFile: join(userData, `browser-cookie-imports-${scope}${suffix}.json`),
      snapshot: join(userData, `browser-session-cookies-${scope}${suffix}.json`),
    }
  }
  function contextForProfile(profileId: string): BrowserContext {
    const existing = contexts.get(profileId)
    if (existing) return existing
    const record = browserProfiles.list().find((item) => item.id === profileId)
    if (!record) throw new Error('未找到该浏览器配置。')
    const target = acquire(ordinaryPartition(account, profileId), false)
    const files = filesFor(profileId)
    const context: BrowserContext = {
      id: profileId,
      name: record.name,
      cookieImports: createCookieImportService({
        partition: target.name,
        session: target.session,
        recordFile: files.recordFile,
      }),
      sessionCookies: createSessionCookieStore({
        session: target.session,
        file: files.snapshot,
      }),
    }
    contexts.set(profileId, context)
    return context
  }
  function contextForPage(pageId: string | undefined): BrowserContext {
    if (pageId === undefined) return contextForProfile(browserProfiles.activeId())
    const id = pageProfiles.get(pageId)
    const target = pages.get(pageId)
    if (!id || !target || target.partition().privateMode)
      throw new CookieImportError('blocked', '普通网页已关闭或已切换，请重新打开菜单。')
    return contextForProfile(id)
  }
  function currentSite(pageId: string | undefined) {
    const state = pages.get(pageId)?.snapshot()
    if (!state?.url || state.error || state.loading || state.privateMode) return
    const address = browserUrl(state.url, appOrigin)
    return address ? siteOfHost(new URL(address).hostname) ?? undefined : undefined
  }
  function allProfileContexts(): BrowserContext[] {
    return browserProfiles.list().map((item) => contextForProfile(item.id))
  }

  async function cookieOperation(
    context: BrowserContext, id: string, validate: () => boolean,
    run: (operation: CookieOperation) => Promise<CookieImportOutcome | undefined>,
    signal?: AbortSignal,
  ) {
    if (maintenance || pending.has(context.id)) throw new CookieImportError('blocked', '正在处理浏览器数据，请稍后重试。')
    const entry = { id, abort: new AbortController(), writing: false }
    const controller = signal ? AbortSignal.any([entry.abort.signal, signal]) : entry.abort.signal
    const check = () => {
      if (controller.aborted || disposed || owner.isDestroyed()) throw new CookieImportError('canceled', '已取消操作。')
      if (!validate()) throw new CookieImportError('blocked', '网页或配置已变化，请重新选择。')
    }
    pending.set(context.id, entry)
    try {
      await context.sessionCookies.ready()
      check()
      const outcome = await run({
        signal: controller,
        beforeWrite() {
          check()
          entry.writing = true
        },
      })
      if (entry.writing) await context.sessionCookies.flush()
      return outcome
    } finally {
      pending.delete(context.id)
    }
  }

  contextForProfile('default')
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
          if (!id || page.detached() || page.partition().privateMode || page.scope() !== projectId) continue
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
    async (turn, targetPageId, sourceText, signal) => {
      const version = generation
      const targetPage = pages.get(targetPageId)
      const snapshot = targetPage?.snapshot()
      if (!targetPage || targetPage.detached() || !snapshot || snapshot.error || snapshot.loading || targetPage.partition().privateMode) {
        throw new BrowserError('只能从普通页面请求导入 Cookie。')
      }
      let currentUrl: URL
      try {
        currentUrl = new URL(snapshot.url)
      } catch {
        throw new BrowserError('当前页面没有可导入 Cookie 的普通网站地址。')
      }
      if ((currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') || !currentUrl.hostname) {
        throw new BrowserError('当前页面没有可导入 Cookie 的普通网站地址。')
      }
      const site = siteOfHost(currentUrl.hostname)
      if (!site) throw new BrowserError('当前网站不支持 Cookie 导入。')
      if (maintenance) throw new BrowserError('正在处理浏览器数据，请稍后重试。')
      const context = contextForPage(targetPageId)
      const status = await context.cookieImports.status().catch((error: unknown) => {
        throw new BrowserError(error instanceof Error ? error.message : '无法读取 Cookie 导入来源。')
      })
      const sources = await context.cookieImports.sources().catch((error: unknown) => {
        throw new BrowserError(error instanceof Error ? error.message : '无法读取 Cookie 导入来源。')
      })
      const requested = sourceText?.trim().toLowerCase()
      const source = requested
        ? sources.find((item) => item.family === requested)
        : (status ? sources.find((item) => item.family === status.source.family) : undefined) ?? sources[0]
      if (!source) {
        throw new BrowserError(
          requested
            ? `没有找到可导入的浏览器来源“${requested}”。可用：chrome、edge、arc、brave、chromium、vivaldi、firefox、safari。`
            : '没有找到可导入的本机浏览器来源。',
        )
      }
      const preferredProfile = status?.source.family === source.family
        ? status.source.profile
        : source.selectedProfile
      const profile = source.profiles.find((item) => item.id === preferredProfile) ?? source.profiles[0]
      if (!profile) throw new BrowserError('所选浏览器没有可用配置。')
      if (signal.aborted) throw new BrowserError('本轮网页控制已停止。')
      const cleanLabel = (value: string) =>
        value.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80)
      const approved = await turn.approve(
        '浏览器 · 导入 Cookie',
        [
          `来源：${cleanLabel(source.label)}（${cleanLabel(profile.name)}）`,
          `范围：仅 ${site}（${currentUrl.origin}）`,
          `写入：Everon 的浏览器配置「${cleanLabel(context.name)}」`,
          '会在本机读取来源浏览器的 Cookie 数据，仅向目标配置写入此网站及子域的 Cookie。获准操作网页的 Agent 可能使用该登录状态。不会导入密码或将 Cookie 值发送给模型。',
        ].join('\n'),
        browserImportApproval(currentUrl.origin, signal),
      )
      if (!approved) throw new BrowserError('用户未授权导入 Cookie。')
      if (signal.aborted) throw new BrowserError('本轮网页控制已停止。')
      const outcome = await cookieOperation(context, randomUUID(),
        () => generation === version && !targetPage.detached() && pages.get(targetPageId) === targetPage &&
          contextForPage(targetPageId) === context && currentSite(targetPageId) === site &&
          targetPage.snapshot().url === snapshot.url,
        operation => context.cookieImports.import({
          source: { family: source.family, profile: profile.id },
          sites: [site],
        }, operation), signal)
      if (!outcome?.ok) throw new BrowserError(outcome?.message ?? '已取消操作。')
      const summary = outcome.summary
      const parts = [summary.importedCookies > 0
        ? `已导入 ${summary.importedCookies} 个 Cookie（${site}）`
        : `没有写入新的 Cookie（${site}）`]
      if (summary.skippedCookies > 0) parts.push(`跳过 ${summary.skippedCookies} 个`)
      if (summary.warnings.length > 0) {
        parts.push(`有 ${summary.warnings.length} 项导入警告，请在浏览器「更多」菜单查看`)
      }
      return parts.join('；') + '。请重新读取或刷新页面。'
    },
  )
  const sharing = new BrowserLink(connection, control, () => {
    if (disposed) return
    for (const [pageId,page] of pages) {
      if (pageId && !page.detached() && !page.partition().privateMode) report({ ...page.snapshot(),pageId,sharedBrowser:sharing.status(page.scope()) })
    }
  })
  const links = createLinkActions({
    owner, appOrigin, ordinary, profile,
    openWindow(url, scope) {
      const tab = newWindowTab(false)
      if (!tab) throw new Error('无法打开新窗口')
      try {
        openWindow(tab, scope, false)
        tab.navigate(url)
      } catch (error) {
        forgetPage(tab.id, true)
        throw error
      }
    },
  })
  let focusedId: string | undefined
  function markFocus(id: string | undefined) {
    if (id) focusedId = id
  }
  function clearFocus(id: string | undefined) {
    if (id && focusedId === id) focusedId = undefined
  }

  function forgetPage(id: string, explicit = false) {
    const item = pages.get(id)
    if (!item) return
    pages.delete(id)
    pageProfiles.delete(id)
    clearFocus(id)
    if (explicit && !item.partition().privateMode) profile.forget(id)
    item.dispose()
    closeUnusedShare(item.scope())
  }

  function closeUnusedShare(scope: string | undefined) {
    if (sharing.status(scope)?.phase !== 'off' && ![...pages.values()].some(
      other => !other.detached() && !other.partition().privateMode && other.scope() === scope,
    )) sharing.close()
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
    const context = profileId ? contextForProfile(profileId) : undefined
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
      : Promise.all([extensions.start(), context!.sessionCookies.ready()]).then(() => undefined), {
      diagnostics, feedback, profileId,
      focus: () => markFocus(pageId),
      clearControl: (id?: string) => control.clear(id),
      agentInput: () => control.dispatching(pageId),
      agentPopup: (url: string) => !!pageId && control.popup(pageId,url),
      blur: () => clearFocus(pageId),
      windowEvent: (op, projectId, intent) => {
        if (!pageId || disposed || pages.get(pageId) !== current) return
        const title = current.snapshot().title
        if (op === 'closed') forgetPage(pageId, true)
        if (op === 'detached') closeUnusedShare(projectId)
        report({ ...empty, tabWindow: {
          op, pageId, projectId, ...(privateMode && { privateMode: true }), title, ...(intent && { intent }),
        } })
      },
      createPopup: (url: string) => {
        if (!pageId || disposed || pages.get(pageId) !== current) return
        const window = current.windowTabs()
        if (window) {
          if (window.active(pageId)) window.open({ privateMode, profileId }, url)
          return
        }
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

  function newWindowTab(privateMode: boolean, profileId?: string) {
    if (disposed || owner.isDestroyed() || maintenance) return
    if (profileId && !browserProfiles.list().some(item => item.id === profileId)) return
    const pageId = randomUUID()
    return pageFor(pageId, { op: 'state', pageId, privateMode }, profileId)?.windowPage()
  }

  function openWindow(tab: WindowPage, scope: string, fromDrag: boolean) {
    const tabs = new DetachedTabs(owner, scope, {
      create: source => newWindowTab(source.privateMode, source.profileId),
      command: (cmd, source) => request(cmd, source),
    }, fromDrag)
    tabs.start(tab)
  }

  async function request(command: SidebarBrowserCommand, source?: DetachedTabs): Promise<SidebarBrowserState> {
    // Only the owning toolbar can command a page. Ignore stale workbench
    // updates such as the old component unmounting after a tab moves.
    if (command.op !== 'detachTab' && command.pageId && pages.get(command.pageId)?.windowTabs() !== source)
      return { ...empty, pageId: command.pageId }
    if (source && !source.active(command.pageId)) throw new Error('标签已切换')
    const exclusive = ['clearCookies', 'clearGoogleCookies', 'clearSiteData', 'removeBrowserProfile',
      'switchBrowserProfile', 'createBrowserProfile'].includes(command.op)
    if (!exclusive) return dispatch(command, source)
    if (maintenance || pending.size) return { ...empty, error: '正在处理浏览器数据，请稍后重试。' }
    maintenance = true
    generation++
    for (const context of contexts.values()) context.cookieImports.dismissConfirmation()
    try {
      return await dispatch(command, source)
    } finally {
      maintenance = false
    }
  }

  async function dispatch(command: SidebarBrowserCommand, source?: DetachedTabs): Promise<SidebarBrowserState> {
    const { pageId } = command
    const tagged = (current: SidebarBrowserState) =>
      pageId ? { ...current, pageId } : current
    if (disposed || owner.isDestroyed()) return tagged(empty)
    if (command.op === 'detachTab') {
      const target = pages.get(command.pageId)
      const scope = command.projectId ?? 'cloud'
      if (maintenance || !target || target.detached() || !target.canDetach() ||
          (target.scope() && target.scope() !== scope))
        return tagged({ ...empty, error: '标签页已变化，请重新选择。' })
      control.takeover(command.pageId)
      try {
        openWindow(target.windowPage(), scope, !!command.fromDrag)
      } catch {
        return tagged({ ...target.snapshot(), error: '无法移至新窗口，请稍后重试。' })
      }
      report({ ...empty, tabWindow: { op: 'detached', pageId: command.pageId, projectId: scope,
        title: target.snapshot().title, ...(target.partition().privateMode && { privateMode: true }) } })
      closeUnusedShare(scope)
      return tagged(target.snapshot())
    }
    if (command.op === 'browserChoices' || command.op === 'openInBrowser' || command.op === 'forgetBrowser') {
      const target = pages.get(command.pageId)
      const snapshot = target?.snapshot()
      const url = snapshot?.url && browserUrl(snapshot.url, appOrigin)
      const wc = target?.visibleView(source)?.webContents
      if (!target || !snapshot || !url || !wc || wc.isDestroyed() || snapshot.loading || snapshot.error ||
          wc.getURL() !== url || !target.isVisible(source) ||
          (command.op !== 'browserChoices' && command.expectedUrl !== url))
        throw new Error('当前网页已变化，请重新打开菜单。')
      const privateMode = target.partition().privateMode
      if (privateMode && (command.op !== 'openInBrowser' || command.browser !== 'default' || command.remember))
        throw new Error('无痕页不使用普通页的浏览器偏好。')
      const origin = new URL(url).origin
      if (command.op === 'openInBrowser') {
        await openInBrowser(command.browser, url)
        if (!disposed && command.remember) profile.rememberBrowser(origin, command.browser)
        return tagged(snapshot)
      }
      if (command.op === 'forgetBrowser') profile.rememberBrowser(origin)
      return tagged({ ...snapshot, browserChoices: {
        origin, available: availableBrowsers(), preferred: profile.preferredBrowser(origin),
      } })
    }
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
      if (!target || !target.isInteractive(source)) return tagged(empty)
      const frame = await target.coverFrame(source)
      // Only the coverFrame reply may carry the image, and only for the same visible page.
      if (disposed || owner.isDestroyed()) return tagged(empty)
      if (pages.get(command.pageId) !== target || !target.isVisible(source) || !frame) return tagged(empty)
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
          const context = contexts.get(id)
          const files = filesFor(id)
          const name = ordinaryPartition(account, id)
          const entry = partitions.get(name)
          const isolated = entry?.session ?? preparePartition(name)
          await context?.sessionCookies.ready()
          await isolated.closeAllConnections()
          await isolated.clearData()
          if (context) {
            await context.cookieImports.forget()
            await context.sessionCookies.clear()
          } else {
            await createCookieRecordStore(files.recordFile).forget()
            removeSessionCookieFiles(files.snapshot)
          }
          profile.forgetProfile(id)
          browserProfiles.remove(id)
          context?.cookieImports.dispose()
          context?.sessionCookies.dispose()
          contexts.delete(id)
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
    if (
      command.op === 'browserPasswords' || command.op === 'revealBrowserPassword' ||
      command.op === 'removeBrowserPassword' || command.op === 'clearBrowserPasswords'
    ) {
      try {
        if (command.op === 'revealBrowserPassword') {
          const password = browserPasswords.reveal(command.id)
          if (password === null) {
            return tagged({ ...empty, error: '未找到该密码，可能已被删除。', errorCode: 'PASSWORD_NOT_FOUND' })
          }
          return tagged({
            ...empty,
            browserPasswords: browserPasswords.list(),
            browserPasswordReveal: { id: command.id, password },
          })
        }
        if (command.op === 'removeBrowserPassword') browserPasswords.remove(command.id)
        if (command.op === 'clearBrowserPasswords') browserPasswords.clear()
        return tagged({ ...empty, browserPasswords: browserPasswords.list() })
      } catch (error) {
        return tagged({
          ...empty,
          error: (error instanceof Error ? error.message : '密码库操作失败。').slice(0, 512),
          errorCode: 'PASSWORD_ERROR',
        })
      }
    }
    if (command.op === 'importBrowserData') {
      try {
        const source = await resolveCookieSource(command.source)
        const kinds = new Set(command.kinds)
        const warnings: string[] = []
        const warn = (message: string) => {
          if (warnings.length < 20) warnings.push(message.slice(0, 512))
        }
        let historyCount = 0
        let passwordCount = 0
        let extensionCount = 0
        let skipped = 0
        let library: SidebarBrowserState['library']
        if (kinds.has('history')) {
          try {
            if (!source.profileDir) throw new Error('未找到该浏览器配置目录。')
            const entries = source.kind === 'chromium'
              ? readChromiumHistory(source.profileDir)
              : source.kind === 'firefox'
                ? readFirefoxHistory(source.profileDir)
                : null
            if (entries === null) warn('暂不支持导入 Safari 的浏览历史。')
            else {
              const imported = profile.importHistory(entries)
              historyCount += imported.count
              library = imported.library
              if (entries.length === 0) warn('没有可导入的浏览历史。')
            }
          } catch (error) {
            warn(error instanceof Error ? error.message : '浏览器历史读取失败。')
          }
        }
        if (kinds.has('passwords')) {
          if (source.kind !== 'chromium') {
            warn('密码导入目前仅支持 Chrome、Edge、Arc、Brave、Chromium 和 Vivaldi。')
          } else {
            try {
              const imported = await readChromiumPasswords(source)
              const counts = browserPasswords.import(imported.passwords)
              passwordCount += counts.added + counts.updated
              skipped += imported.skipped
              for (const warning of imported.warnings) warn(warning)
              if (imported.passwords.length === 0) warn('没有可导入的密码，或加密数据无法读取。')
            } catch (error) {
              warn(error instanceof Error ? error.message : '浏览器密码读取失败。')
            }
          }
        }
        if (kinds.has('extensions')) {
          if (source.kind !== 'chromium') {
            warn('扩展导入目前仅支持 Chrome、Edge、Arc、Brave、Chromium 和 Vivaldi。')
          } else if (source.profileDir) {
            try {
              const found = findChromiumExtensions(source.profileDir)
              if (found.length === 0) warn('该浏览器配置中没有找到已安装的扩展。')
              if (found.length > 0) {
                const imported = await extensions.importDirectories(found)
                extensionCount += imported.installed
                skipped += imported.skipped
                for (const failure of imported.errors) warn(failure)
              }
            } catch (error) {
              warn(error instanceof Error ? error.message : '浏览器扩展导入失败。')
            }
          }
        }
        return tagged({
          ...empty,
          browserDataImportResult: {
            source: command.source,
            historyCount,
            passwordCount,
            extensionCount,
            skipped,
            warnings,
          },
          ...(library ? { library } : {}),
          browserPasswords: browserPasswords.list(),
          extensions: await extensions.command({ op: 'extensions' }).catch(() => undefined),
        })
      } catch (error) {
        return tagged({
          ...empty,
          error: (error instanceof Error ? error.message : '导入浏览器数据失败。').slice(0, 512),
          errorCode: error instanceof CookieImportError ? error.code : 'BROWSER_IMPORT_ERROR',
        })
      }
    }
    if (
      command.op === 'cookieImportStatus' || command.op === 'cookieSources' ||
      command.op === 'cookieSourceSites' || command.op === 'cookieImport' || command.op === 'cookieImportFile' ||
      command.op === 'cookieImportCancel' || command.op === 'cookieRefresh' || command.op === 'clearCookies'
      || command.op === 'clearGoogleCookies'
    ) {
      try {
        if (command.op === 'cookieImportCancel') {
          const entry = [...pending.values()].find(item => item.id === command.operationId)
          if (!entry) return tagged(empty)
          if (entry.writing) throw new CookieImportError('blocked', '写入已开始，无法取消，请等待最终结果。')
          entry.abort.abort()
          return tagged(empty)
        }
        if (maintenance && command.op !== 'clearCookies' && command.op !== 'clearGoogleCookies')
          throw new CookieImportError('blocked', '正在处理浏览器数据，请稍后重试。')
        const targetContext = contextForPage(pageId)
        if (command.op === 'cookieImportStatus') {
          return tagged({ ...empty, cookieImport: await targetContext.cookieImports.status() })
        }
        if (command.op === 'cookieSources') {
          const cookieSources = await targetContext.cookieImports.sources({ includeUnavailable: true })
          return tagged({
            ...empty, cookieSources, cookieSite: pageId ? currentSite(pageId) : undefined,
            browserProfileId: targetContext.id, browserProfiles: browserProfiles.list(),
          })
        }
        if (command.op === 'cookieSourceSites') {
          return tagged({
            ...empty,
            cookieSourceSites: { source: command.source, sites: await targetContext.cookieImports.sites(command.source) },
          })
        }
        if (command.op === 'clearCookies') {
          const all = allProfileContexts()
          await Promise.all(all.map(item => item.sessionCookies.ready()))
          const cleared = await Promise.allSettled([...partitions.values()].map(entry =>
            entry.session.clearStorageData({ storages: ['cookies'] })))
          const removed = await Promise.allSettled(all.flatMap(item => [
            item.cookieImports.forget(), item.sessionCookies.clear(),
          ]))
          if ([...cleared, ...removed].some(result => result.status === 'rejected'))
            throw new CookieImportError('import-failed', 'Cookie 或本地副本未完整清除，请重试。')
          return tagged({ ...empty, cookieImport: null, library: await profile.command({ op: 'library' }) })
        }
        if (command.op === 'clearGoogleCookies') {
          const profileContexts = allProfileContexts()
          await Promise.all(profileContexts.map(item => item.sessionCookies.ready()))
          let cleared = 0
          let failed = false
          for (const entry of partitions.values()) {
            let jar: Awaited<ReturnType<typeof createCookieJar>> | undefined
            try {
              jar = await createCookieJar(entry.session)
              const cookies = (await jar.readAll()).filter((cookie) => siteOfHost(cookie.domain) === 'google.com')
              if (cookies.length > 0) {
                await jar.remove(cookies)
                await jar.flush()
                if ((await jar.readAll()).some(item => siteOfHost(item.domain) === 'google.com')) failed = true
                else cleared += cookies.length
              }
            } catch {
              failed = true
            } finally {
              if (jar) await jar.dispose().catch(() => undefined)
            }
          }
          const cleaned = await Promise.allSettled(profileContexts.map(context => context.sessionCookies.flushAfterSiteClear()))
          if (failed || cleaned.some(result => result.status === 'rejected'))
            throw new CookieImportError('import-failed', '部分 Google Cookie 未能清除，请重试。')
          return tagged({
            ...empty,
            cookieImport: await targetContext.cookieImports.status(),
            notice: cleared > 0 ? `已清除 ${cleared} 个 Google Cookie。` : '没有可清除的 Google Cookie。',
          })
        }
        const targetPage = pageId ? pages.get(pageId) : undefined
        const validate = () => {
          if (contextForPage(pageId) !== targetContext || (pageId && pages.get(pageId) !== targetPage) ||
            targetPage?.windowTabs() !== source || (source && !source.active(pageId))) return false
          if (command.op === 'cookieRefresh') return true
          return command.profileId === targetContext.id &&
            (command.scope.kind !== 'page' || (!!pageId && currentSite(pageId) === command.scope.site))
        }
        const operationId = command.op === 'cookieRefresh' ? randomUUID() : command.operationId
        const outcome = await cookieOperation(targetContext, operationId, validate, async operation => {
          if (command.op === 'cookieRefresh')
            return targetContext.cookieImports.refresh({ confirmationId: command.confirmationId }, operation)
          const sites = command.scope.kind === 'page' ? [command.scope.site]
            : command.scope.kind === 'chosen' ? command.scope.sites : undefined
          if (command.op === 'cookieImportFile') {
            const picked = await dialog.showOpenDialog(source?.window ?? owner, {
              title: '导入 Cookie 文件',
              properties: ['openFile'],
              filters: [
                { name: 'Cookie 文件', extensions: ['json', 'txt'] },
                { name: '所有文件', extensions: ['*'] },
              ],
            })
            if (picked.canceled || !picked.filePaths[0]) return
            if (!validate()) throw new CookieImportError('blocked', '网页或配置已变化，请重新选择。')
            return targetContext.cookieImports.importFile(picked.filePaths[0], sites, operation)
          }
          return targetContext.cookieImports.import({ source: command.source, sites }, operation)
        })
        if (!outcome) return tagged(empty)
        if (!outcome.ok) return tagged({ ...empty, error: outcome.message.slice(0, 512), errorCode: outcome.code })
        return tagged({ ...empty, cookieImportResult: outcome.summary, cookieImport: outcome.status })
      } catch (error) {
        return tagged({
          ...empty,
          error: error instanceof CookieImportError ? error.message.slice(0, 512) : 'Cookie 操作失败，请重试。',
          errorCode: error instanceof CookieImportError ? error.code : 'COOKIE_IMPORT_ERROR',
        })
      }
    }
    const page = pageFor(pageId, command)
    if ((command.op === 'close' || command.op === 'dispose') && pageId) feedback.clear(pageId)
    if (command.op === 'diagnostics') {
      const base = page?.snapshot() ?? empty
      if (!pageId || !page || page.partition().privateMode) return tagged(base)
      try {
        const view = page.visibleView(source)
        const info = view && !view.webContents.isDestroyed() ? diagnostics.snapshot(view.webContents.id) : undefined
        return tagged({ ...base, diagnostics: info })
      } catch {
        return tagged(base)
      }
    }
    if (command.op === 'clearDiagnostics') {
      const base = page?.snapshot() ?? empty
      if (pageId && page && !page.partition().privateMode) {
        const view = page.visibleView(source)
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
      if (!page?.returning()) forgetPage(command.pageId)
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
        if (command.op === 'clearSiteData') {
          const all = allProfileContexts()
          await Promise.all(all.map(item => item.sessionCookies.ready()))
          const [cleared] = await Promise.allSettled([profile.command(command)])
          const removed = await Promise.allSettled(all.flatMap(item => [
            item.cookieImports.forget(), item.sessionCookies.clear(),
          ]))
          if (cleared.status === 'rejected' || removed.some(result => result.status === 'rejected'))
            throw new Error('站点数据或本地副本未完整清除，请重试。')
          return tagged({ ...base, library: cleared.value, cookieImport: null })
        }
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
      if (source) return tagged(state)
      const sharedBrowser=sharing.status(page.scope())
      if (pageId && command.op==='bounds' && prior!==page.scope() && sharedBrowser?.phase!=='off')
        report({...state,pageId,sharedBrowser})
      if (command.op==='close' && sharedBrowser?.phase!=='off' &&
        ![...pages.values()].some(other=>!other.detached() && other.scope()===page.scope() && other.snapshot().url && !other.partition().privateMode))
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
    for (const context of contexts.values()) {
      context.cookieImports.dispose()
      context.sessionCookies.dispose()
    }
    for (const op of pending.values()) op.abort.abort()
    contexts.clear()
    pageProfiles.clear()
    owner.off('resize', layout)
    owner.off('closed', dispose)
    focusedId = undefined
    for (const page of pages.values()) {
      page.close()
    }
    pages.clear()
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
  // A private tab may host its own menu without exposing its webContents
  // through the ordinary extension or Agent APIs.
  function canShowMenu(pageId: string) {
    return !disposed && !!pages.get(pageId)?.isVisible()
  }
  function removeProject(projectId: string) {
    for (const [id, page] of pages) {
      if (!id || !page.detached() || page.scope() !== projectId) continue
      forgetPage(id, true)
      report({ ...empty, tabWindow: { op: 'closed', pageId: id, projectId } })
    }
  }
  return { request, dispose, removeProject, getVisibleGuest, canShowMenu, bindBrowser: control.bind, bindReview: feedback.bind }
}

function browserPage(
  owner: BrowserWindow,
  appOrigin: string,
  profile: Profile,
  pageId: string | undefined,
  part: Partition,
  publish: (state: SidebarBrowserState) => void,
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
    windowEvent(op: TabWindowEvent['op'], projectId: string, intent?: TabWindowEvent['intent']): void
  },
) {
  const isolated = part.session
  const privateMode = part.privateMode
  let page: WebContentsView | undefined
  let floating: DetachedTabs | undefined
  let awaitingMount = false
  let returningDrag = false
  const host = () => floating?.window ?? owner
  function report(next: SidebarBrowserState) {
    if (floating && pageId) floating.update(pageId, next)
    else publish(next)
  }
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
  let loginTimer: ReturnType<typeof setTimeout> | undefined
  let loginCheck = 0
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

  function pageBounds() {
    const window = host()
    if (!rect || window.isDestroyed() || window.webContents.isDestroyed() || (floating && !floating.active(pageId))) return
    return browserBounds(rect, window.getContentSize(), window.webContents.getZoomFactor(), !!floating)
  }

  function layout() {
    if (!page || owner.isDestroyed() || owner.webContents.isDestroyed()) return
    const bounds = pageBounds()
    if (bounds) page.setBounds(bounds)
    page.setVisible(!!bounds)
    if (!bounds && !covered) hooks.clearControl?.(pageId)
    if (!bounds) endPick()
  }

  function markReturn(value: boolean) {
    if (returningDrag === value || !scope) return
    returningDrag = value
    hooks.windowEvent(value ? 'dragStart' : 'dragEnd', scope)
  }

  function leaveWindow() {
    const previous = floating
    markReturn(false)
    floating = undefined
    if (pageId) previous?.release(pageId)
  }

  // Moving the existing view preserves the document, form state and history.
  // New tabs join the window before their first navigation creates a view.
  function enter(window: DetachedTabs, projectId: string) {
    if (floating || !pageId || owner.isDestroyed() || page?.webContents.isDestroyed())
      throw new Error('网页已关闭')
    const oldRect = rect
    const oldScope = scope
    let removed = false
    try {
      endPick(undefined, false)
      endFeedback()
      hooks.feedback.clear(pageId)
      hooks.clearControl?.(pageId)
      hooks.blur?.()
      watchId = undefined
      lastUserAction = 0
      frameRevision++
      rect = undefined
      covered = false
      scope = projectId
      if (page) {
        page.setVisible(false)
        owner.contentView.removeChildView(page)
        removed = true
        window.window.contentView.addChildView(page)
      }
      floating = window
    } catch (error) {
      if (page && removed && !owner.isDestroyed()) owner.contentView.addChildView(page)
      rect = oldRect
      scope = oldScope
      layout()
      throw error
    }
  }

  function revealOwner() {
    if (owner.isDestroyed()) return
    if (owner.isMinimized()) owner.restore()
    owner.show()
    owner.focus()
  }

  function dock(intent?: TabWindowEvent['intent']) {
    if (!floating || !scope || owner.isDestroyed()) return
    const previous = floating.window
    if (page) {
      page.setVisible(false)
      if (!previous.isDestroyed()) previous.contentView.removeChildView(page)
      owner.contentView.addChildView(page)
    }
    rect = undefined
    covered = false
    awaitingMount = true
    frameRevision++
    leaveWindow()
    hooks.windowEvent('dock', scope, intent)
    revealOwner()
  }

  function windowPage(): WindowPage {
    if (!pageId) throw new Error('无法打开独立窗口')
    return {
      id: pageId, privateMode, profileId: hooks.profileId,
      snapshot: () => state, enter, dock, layout, navigate,
      hide: () => { request({ op: 'hide', pageId }) },
      close: () => { if (scope) hooks.windowEvent('closed', scope) },
      dragging: markReturn,
      settings() {
        if (!scope) return
        hooks.windowEvent('settings', scope)
        revealOwner()
      },
    }
  }

  function close() {
    if (loginTimer) clearTimeout(loginTimer)
    loginTimer = undefined
    loginCheck++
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
    if (!host().isDestroyed()) host().contentView.removeChildView(previous)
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
    const interactive = () => live() && view.getVisible() && !host().isDestroyed() &&
      host().isFocused() && host().isVisible() && !host().isMinimized()
    function update(change: Partial<SidebarBrowserState>) {
      if (!live()) return
      const history = wc.navigationHistory
      state = {
        ...state, ...change, zoom: readZoom(), canGoBack: history.canGoBack(), canGoForward: history.canGoForward(),
      }
      report(state)
    }
    async function inspectLogin(generation: number) {
      if (privateMode || !live() || state.loading) return
      const current = wc.getURL()
      const currentUrl = browserUrl(current, appOrigin)
      if (!currentUrl) return
      const url = new URL(currentUrl)
      const site = siteOfHost(url.hostname)
      if (!site) return
      let hasPassword = false
      try {
        hasPassword = await wc.executeJavaScript(LOGIN_FORM_SCRIPT, true) === true
      } catch {
        hasPassword = false
      }
      if (generation !== loginCheck || !live() || wc.getURL() !== current) return
      let hasCookies = false
      if (hasPassword) {
        try {
          hasCookies = (await wc.session.cookies.get({ url: url.origin })).length > 0
        } catch {
          hasCookies = true
        }
      }
      if (generation !== loginCheck || !live() || wc.getURL() !== current) return
      if (!hasPassword || hasCookies) {
        if (state.loginHint) update({ loginHint: undefined })
        return
      }
      if (state.loginHint?.origin === url.origin && state.loginHint.site === site) return
      update({ loginHint: { origin: url.origin, site } })
    }
    function scheduleLoginHint(delay = 450) {
      if (privateMode || !live()) return
      const generation = ++loginCheck
      if (loginTimer) clearTimeout(loginTimer)
      loginTimer = setTimeout(() => {
        loginTimer = undefined
        if (generation !== loginCheck) return
        void inspectLogin(generation)
      }, delay)
      loginTimer.unref?.()
    }
    function clearLoginHint() {
      loginCheck++
      if (loginTimer) clearTimeout(loginTimer)
      loginTimer = undefined
      if (state.loginHint) update({ loginHint: undefined })
    }
    function guard(event: Electron.Event<{ url: string; isMainFrame: boolean }>) {
      const next = (event as unknown as { url: string }).url
      if (live() && browserUrl(next, appOrigin)) return
      event.preventDefault()
      if (event.isMainFrame) update({ loading: false, error: blocked, errorCode: 'ERR_BLOCKED_URL' })
    }
    const allow = (): Electron.WindowOpenHandlerResponse => ({
      action: 'allow',
      overrideBrowserWindowOptions: {
        show: true, parent: BrowserWindow.fromWebContents(host().webContents) ?? undefined,
        frame: true, width: 520, height: 680, alwaysOnTop: false, webPreferences: restricted,
      },
    })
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
        return allow()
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
      if (!menuVisible(host(), pageId ?? '') && !state.picking && !state.feedbackPicking &&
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
      if (floating && key.code === 'Tab' && key.control && !key.alt && !key.meta) {
        event.preventDefault()
        if (!key.isAutoRepeat) floating.cycle(key.shift)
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
      if (floating && pageId) {
        const op = key.code === 'KeyT' ? (key.shift ? 'reopen' : 'new')
          : key.shift && key.code === 'KeyN' ? 'private'
          : !key.shift && key.code === 'KeyW' ? 'close' : undefined
        if (op) {
          event.preventDefault()
          if (!key.isAutoRepeat) floating.action(op, pageId)
          return
        }
        if (key.shift || !['KeyL', 'KeyF', 'KeyH'].includes(key.code)) return
        host().focus()
        host().webContents.focus()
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
      if (mouse.type === 'mouseDown' && dismissLiveMenu(host())) {
        event.preventDefault()
        return
      }
      if (!floating && mouse.type === 'mouseDown') hooks.focus?.()
      // 仅未处于选取/引用反馈、且无菜单遮挡时授予一次弹窗许可。
      if (mouse.type === 'mouseDown' && !state.picking && !state.feedbackPicking && !menuVisible(host(), pageId ?? '')) {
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
      clearLoginHint()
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
      if (main) {
        commit(url)
        scheduleLoginHint()
      }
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
    wc.on('did-stop-loading', () => {
      update({ loading: false })
      scheduleLoginHint()
    })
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
        if (!host().isDestroyed()) host().contentView.removeChildView(view)
        state = privateMode ? { ...empty, privateMode: true, url: state.url, error: '网页已关闭，请重新加载。' }
          : { ...empty, url: state.url, error: '网页已关闭，请重新加载。' }
        report(state)
      }
    })
    view.setVisible(false)
    host().contentView.addChildView(view)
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

  function visible(source?: DetachedTabs) {
    if (floating !== source || !page || owner.isDestroyed() || owner.webContents.isDestroyed() || page.webContents.isDestroyed()) return false
    if (!page.getVisible() || covered || !rect) return false
    if (!pageBounds()) return false
    return page.webContents.getURL() === state.url
  }

  function interactive(source?: DetachedTabs) {
    return visible(source) && host().isFocused() && host().isVisible() && !host().isMinimized()
  }

  // One frame of the currently visible guest, at most 1920 wide, JPEG. Never throws details.
  async function coverFrame(source?: DetachedTabs): Promise<string | undefined> {
    if (!interactive(source) || !page) return undefined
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
      if (!interactive(source) || page !== view || wc.isDestroyed() || owner.isDestroyed()) return undefined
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
          if (frameRevision !== revision || !interactive(source) || wc.getURL() !== url || state.url !== url || committed?.url !== url || state.error) return undefined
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
        awaitingMount = false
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
        awaitingMount = false
        if (boundsProjectId !== undefined && boundsProjectId !== command.projectId) hooks.clearControl?.(pageId)
        rect = command
        boundsProjectId = command.projectId
        if (!floating) scope = command.projectId ?? 'cloud'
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
    destroy()
    if (privateMode) onPrivateEmpty()
  }

  function destroy() {
    close()
    leaveWindow()
  }

  return {
    request, layout, close: destroy, dispose, windowPage,
    canDetach: () => page
      ? !page.webContents.isDestroyed() && !!browserUrl(state.url, appOrigin)
      : !state.url && !state.error,
    windowTabs: () => floating,
    detached: () => !!floating,
    returning: () => awaitingMount,
    cancelPending: () => { navigation++ },
    visibleView: (source?: DetachedTabs) => floating === source && page && page.getVisible() && !owner.isDestroyed() ? page : undefined,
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
