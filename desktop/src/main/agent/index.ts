import { app, clipboard, dialog, powerMonitor, screen, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { resourceReplySchema, resourceRequestSchema } from '@best/contracts'
import { createLibrary } from '../resources/library'
import {
  automationBridgeReplySchema,
  automationBridgeRequestSchema,
  backendPluginRequestSchema,
  backendPluginStateSchema,
  branchCommandSchema,
  branchListSchema,
  branchQuerySchema,
  chatLinkRequestSchema,
  chatLinkResultSchema,
  cloudProjectRequestSchema,
  codexThreadQuerySchema,
  codexThreadStateSchema,
  codeGuideRequestSchema,
  codeGuideSchema,
  computerUseCommandSchema,
  computerUseStateSchema,
  devServiceRequestSchema,
  devServiceResultSchema,
  editorDocumentSchema,
  editorReadSchema,
  editorSaveSchema,
  discoveredMcpRequestSchema,
  discoveredMcpListSchema,
  executionImageSchema,
  executionImageVariantSchema,
  generatedImageActionSchema,
  gitCommandSchema,
  guideLearningRequestSchema,
  guideOverviewSchema,
  localSkillDetailSchema,
  localSkillListSchema,
  localSkillRequestSchema,
  localStreamCursorSchema,
  localCommandSchema,
  nativeSuggestionSchema,
  reviewRequestSchema,
  sidebarBrowserCommandSchema,
  sidebarBrowserStateSchema,
  taskImageRequestSchema,
  taskImageSchema,
  terminalCommandSchema,
  terminalEventSchema,
  workbenchLayoutSchema,
} from '@best/contracts'
import { readLogin, type Login } from '../local-host/exchange'
import { HISTORY_BUSY, LOCAL_PROFILE_ID } from '../../shared/local-profile'
import { isCopyText } from '../../shared/clipboard'
import { LOCAL_PROFILE_SCOPE } from '../storage/private-profile'
import { TemporaryHistory } from '../storage/temporary-history'
import { prompts } from '../local-host/prompt'
import type { Send } from '../local-host/messages'
import type { AgentManager } from '../tasks/manager'
import type { PluginWorkspaceRequest } from '../plugins/workspace'
import { clearMcpAppData, mcpAppDataCount } from '../plugins/mcp-app-data'
import { createSidebarBrowser } from '../browser'
import { installLiveMenus } from '../browser/live-menu'
import { createDevServices } from '../browser/services'
import { AgentError, ensure, HistoryBusyError } from './errors'
import { openAgentSession } from './session'
import { createCloudFileSaver } from './save-cloud-file'
import { createGeneratedImageActions } from './generated-image-actions'

const executionImageRequestSchema = z.strictObject({
  taskId: z.uuid(),
  imageId: z.uuid(),
  variant: executionImageVariantSchema,
})

type LocalProfile = Readonly<{ userId: typeof LOCAL_PROFILE_ID }>
type Profile = Login | LocalProfile

function sessionsHome(profile: string) {
  if (process.platform === 'win32') return
  // Keep custom profiles and hosts without Chromium's switch API isolated.
  const useHome = app.commandLine?.hasSwitch?.('user-data-dir') === false
  return join(useHome ? homedir() : profile, '.everon')
}

// Only the API observer can establish a cloud login. A renderer may explicitly
// open this device's separate profile, never supply an account or a token.
export function createAgents(origin: string, api?: string) {
  const temporaryHistory = process.platform === 'win32' ? new TemporaryHistory() : undefined
  let window: BrowserWindow | undefined
  let review: ReturnType<typeof prompts> | undefined
  let login: Login | undefined
  let local: LocalProfile | undefined
  let manager: AgentManager | undefined
  let browser: ReturnType<typeof createSidebarBrowser> | undefined
  let menus: ReturnType<typeof installLiveMenus> | undefined
  let services: ReturnType<typeof createDevServices> | undefined
  let expiry: NodeJS.Timeout | undefined
  let changed: NodeJS.Timeout | undefined
  let closing = Promise.resolve()
  let generation = 0
  let lifetime = 0
  let revision = 0
  let quitting = false
  let locked = false
  let sleeping = false
  let resources: ReturnType<typeof createLibrary> | undefined

  function active(identity: Profile | undefined) {
    if (!identity || quitting || locked || sleeping) return false
    if (!('sessionId' in identity)) return !login && local === identity
    return login?.userId === identity.userId && login.sessionId === identity.sessionId &&
      login.expiresAt > Date.now()
  }

  function connection(identity: Profile, attached: () => boolean) {
    if (!('sessionId' in identity)) return
    ensure(api)
    return {
      api,
      token() {
        ensure(attached() && active(identity) && login)
        return login.accessToken
      },
    }
  }

  function trusted(owner: BrowserWindow) {
    if (window !== owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return false
    const frame = owner.webContents.mainFrame
    const url = frame.url
    return (
      !frame.detached &&
      (url === origin + '/' ||
        url === origin + '/#/' ||
        url === origin + '/#/chat' ||
        url.startsWith(origin + '/#/chat/'))
    )
  }
  function notify() {
    if (changed) return
    changed = setTimeout(() => {
      changed = undefined
      if (window && trusted(window)) window.webContents.send('agent:changed')
    }, 16)
  }
  let previewProject: string | undefined
  function closePreview() {
    if (previewProject && window && !window.isDestroyed()) window.closeFilePreview()
    previewProject = undefined
  }

  function release() {
    closePreview()
    resources?.close()
    resources = undefined
    menus?.close()
    generation++
    lifetime++
    const last = manager
    manager = undefined
    const page = browser
    browser = undefined
    page?.dispose()
    services?.dispose()
    services = undefined
    if (last) closing = Promise.all([closing, last.stop()]).then(() => {})
    if (window && trusted(window)) window.webContents.send('computer-use:reset')
    notify()
  }
  function logout() {
    clearTimeout(expiry)
    login = undefined
    local = undefined
    release()
  }
  function activate(next: Login) {
    if (next.userId !== login?.userId || next.sessionId !== login.sessionId) logout()
    login = next
    clearTimeout(expiry)
    expiry = setTimeout(logout, Math.max(0, next.expiresAt - Date.now()))
    notify()
  }
  function workbenchBrowser(owner: BrowserWindow) {
    const identity = login ?? local
    ensure(identity && active(identity) && menus && trusted(owner))
    if (!browser) {
      const cloud = connection(identity, () => browser === page && trusted(owner))
      const page = createSidebarBrowser(owner, origin, (state) => {
        if (browser !== page || !trusted(owner) || !active(identity)) return
        const parsed = sidebarBrowserStateSchema.safeParse(state)
        if (parsed.success) owner.webContents.send('workbench:browser-state', parsed.data)
      }, { api: cloud?.api ?? LOCAL_PROFILE_SCOPE, userId: identity.userId }, cloud)
      browser = page
    }
    return browser
  }
  function currentManager(next: Profile) {
    ensure(active(next), '请先打开本机工作区或登录 Everon')
    if (!manager) {
      const epoch = lifetime
      const valid = () => epoch === lifetime && active(next)
      const cloud = connection(next, valid)
      const profile = app.getPath('userData')
      manager = openAgentSession(profile, cloud, {
        userId: next.userId,
        temporaryHistory,
        initialRevision: ++revision,
        valid,
        publishComputerUse(state) {
          const owner = window
          if (!owner || !valid() || !trusted(owner)) return
          const parsed = computerUseStateSchema.safeParse(state)
          if (parsed.success && parsed.data.userId === next.userId)
            owner.webContents.send('computer-use:changed', parsed.data)
        },
        bindBrowser: (turn) => {
          if (!window || !valid() || !trusted(window)) return
          // The first browser tool invocation may itself open the first tab.
          return workbenchBrowser(window).bindBrowser(turn)
        },
        bindReview: (turn) => valid() ? browser?.bindReview(turn) : undefined,
        notify() {
          if (!valid()) return
          revision++
          notify()
        },
        terminalEvent(event) {
          const owner = window
          if (!owner || !trusted(owner) || !valid()) return
          ;(services ??= createDevServices()).observe(event)
          const parsed = terminalEventSchema.safeParse(event)
          if (parsed.success) owner.webContents.send('workbench:output', parsed.data)
        },
        async choose(previousRoot) {
          const owner = window
          ensure(owner && trusted(owner) && owner.isFocused() && valid())
          const selected = await dialog.showOpenDialog(owner, {
            title: previousRoot ? '请重新选择原项目目录' : '选择允许读取的项目目录',
            message: process.platform === 'win32'
              ? '退出应用前，本机各工作区都能看到项目和本机 Agent 会话。目录授权仅在本次会话有效。'
              : cloud
                ? '本机各工作区都能看到项目和本机 Agent 会话。仅为当前账号记住目录授权，可在项目设置中撤销。'
                : '本机各工作区都能看到项目和本机 Agent 会话。仅为未登录工作区记住目录授权，可在项目设置中撤销。',
            buttonLabel: previousRoot ? '重新授权原项目' : '授权此项目',
            defaultPath: previousRoot,
            properties: ['openDirectory'],
          })
          if (!selected.canceled && trusted(owner) && valid()) return selected.filePaths[0]
        },
        async chooseBackendDirectory() {
          const owner = window
          if (!owner || owner.isDestroyed() || !trusted(owner) || !valid()) {
            throw new AgentError('当前窗口不可用')
          }
          if (!owner.isFocused() || !owner.isVisible()) {
            throw new AgentError('请先激活当前窗口')
          }
          const picked = await dialog.showOpenDialog(owner, {
            title: '选择本机后端插件目录',
            buttonLabel: '预览插件',
            properties: ['openDirectory']
          })
          if (owner.isDestroyed() || !trusted(owner) || !valid()) {
            throw new AgentError('窗口状态已变化')
          }
          if (picked.canceled || picked.filePaths.length === 0) {
            return undefined
          }
          return picked.filePaths[0]
        },
        async chooseProgram(name) {
          const owner = window
          ensure(owner && trusted(owner) && owner.isFocused() && valid())
          const selected = await dialog.showOpenDialog(owner, {
            title: '选择 ' + name + ' 的命令行程序',
            message: '请仅选择可信的本机可执行文件。重新检测不会自动运行程序。',
            buttonLabel: '使用此程序',
            properties: ['openFile'],
          })
          if (!selected.canceled && trusted(owner) && valid()) return selected.filePaths[0]
        },
        async confirm(title, detail, signal, acceptLabel = '仅允许这一次', service) {
          const owner = window
          if (!owner || !trusted(owner) || !review || !valid()) return false
          const safe = (text: string) =>
            text.replace(/\p{Bidi_Control}/gu, (c) => '\\u' + c.charCodeAt(0).toString(16))
          const decision = service
            ? await review.ask(safe(title), safe(detail), [acceptLabel], signal, undefined, {
                ...service, name: safe(service.name), cwd: safe(service.cwd), command: safe(service.command),
              })
            : await review.ask(safe(title), safe(detail), [acceptLabel], signal)
          return decision === 0 && trusted(owner) && valid() && !signal.aborted
        },
      }, sessionsHome(profile))
    }
    return manager
  }
  function observe(send: Send): Send {
    return async (url, init) => {
      const path = new URL(url).pathname
      if (!api || !path.startsWith('/api/auth/')) return send(url, init)
      // Opening or dismissing sign-in must not kill an unrelated local turn.
      // Switch away from the local profile only once a real login is accepted.
      if (login && path !== '/api/auth/refresh') logout()
      const attempt = ++generation
      const owner = window
      const frame = owner?.webContents.mainFrame
      let accepted = false
      try {
        const response = await send(url, init)
        if (
          path === '/api/auth/logout' ||
          url !== api + path ||
          init.method !== 'POST' ||
          !response.ok ||
          response.redirected ||
          init.redirect !== 'error'
        )
          return response
        try {
          const next = readLogin(await response.clone().json())
          if (
            !quitting &&
            owner &&
            window === owner &&
            !owner.isDestroyed() &&
            frame === owner.webContents.mainFrame &&
            generation === attempt &&
            !init.signal?.aborted
          ) {
            activate(next)
            accepted = true
          }
        } catch {
          return Response.error()
        }
        return accepted ? response : Response.error()
      } finally {
        if (!accepted && generation === attempt && login) logout()
      }
    }
  }
  function attach(owner: BrowserWindow) {
    window = owner
    review = prompts(owner, join(__dirname, '../preload/index.js'), () => {})
    const wc = owner.webContents
    function profileRequest(event: IpcMainInvokeEvent) {
      const identity = login ?? local
      const frame = event.senderFrame
      const epoch = lifetime
      const trustedFrame = () => epoch === lifetime && active(identity) &&
        trusted(owner) && event.sender === wc && wc.mainFrame === frame
      ensure(identity && trustedFrame(), '请先打开本机工作区或登录 Everon')
      return { identity, trustedFrame }
    }
    wc.ipc.handle('workbench:copy-text', async (event, text: unknown, ...extra) => {
      try {
        profileRequest(event)
        if (!owner.isVisible() || owner.isMinimized() || !owner.isFocused() || extra.length || !isCopyText(text))
          return false
        await clipboard.writeText(text)
        return true
      } catch {
        // Do not expose clipboard contents or native exceptions to the renderer.
        return false
      }
    })
    wc.ipc.handle('agent:open-local', async (event, ...args) => {
      const frame = event.senderFrame
      const allowed = () => !quitting && !locked && !sleeping && trusted(owner) &&
        event.sender === wc && wc.mainFrame === frame
      if (args.length || !allowed() || (login && login.expiresAt > Date.now())) return false
      if (login) logout()
      const epoch = lifetime
      try {
        await closing
        if (!allowed() || epoch !== lifetime || login) return false
        local ??= Object.freeze({ userId: LOCAL_PROFILE_ID })
        currentManager(local)
        return true
      } catch (error) {
        // Opening never established a session. A full logout here would
        // invalidate a concurrent sign-in and notify another failing read.
        if (epoch !== lifetime || !allowed() || login) return false
        if (!manager) local = undefined
        if (error instanceof HistoryBusyError) return HISTORY_BUSY
        return false
      }
    })
    const savedImages = new WeakMap<AgentManager, ReturnType<typeof createGeneratedImageActions>>()
    menus = installLiveMenus(
      owner,
      (id, kind) =>
        (kind === 'more' ? !!browser?.canShowMenu(id) : !!browser?.getVisibleGuest(id)) &&
        trusted(owner) && active(login ?? local),
    )
    // Only the dedicated, turn-scoped project channel can forward file excerpts.
    for (const channel of [
      'workbench:browser',
      'workbench:read',
      'workbench:project-files',
      'workbench:chat-link',
      'workbench:task-images',
      'workbench:execution-image',
      'workbench:generated-image-action',
      'workbench:recover-artifacts',
      'workbench:codex-thread-state',
      'workbench:code-guide',
      'workbench:guide-learning',
      'workbench:pty',
      'workbench:layout',
      'workbench:branches',
      'workbench:branch-change',
      'workbench:git',
      'workbench:editor-read',
      'workbench:editor-save',
      'workbench:services',
    ] as const) {
      wc.ipc.handle(channel, async (event, input, fromMenu?: boolean) => {
        try {
          const current = manager
          const frame = event.senderFrame
          const attached = () => manager === current && active(login ?? local) && trusted(owner) && wc.mainFrame === frame
          ensure(current && attached() && event.sender === wc)
          if (channel === 'workbench:codex-thread-state') {
            const query = codexThreadQuerySchema.parse(input)
            if (!owner.isVisible() || owner.isMinimized()) return { result: 'unknown' }
            const state = await current.codexThreadState(query)
            ensure(attached())
            return { result: codexThreadStateSchema.parse(state) }
          }
          if (channel === 'workbench:project-files') {
            ensure(login, '请先登录 Everon')
            const request = cloudProjectRequestSchema.parse(input)
            if (request.op === 'open') ensure(login?.userId === request.userId)
            await current.projectFiles(request, attached)
            ensure(attached())
            return { result: true }
          }
          if (channel === 'workbench:recover-artifacts') {
            const { taskId } = taskImageRequestSchema.parse(input)
            await current.recoverArtifacts(taskId)
            ensure(attached())
            return { result: true }
          }
          if (channel === 'workbench:generated-image-action') {
            const request = generatedImageActionSchema.parse(input)
            const guard = () => ensure(
              attached() && owner.isVisible() && !owner.isMinimized() && owner.isFocused(),
              '请在本机窗口重新点击',
            )
            guard()
            const imageActions = savedImages.get(current) ?? createGeneratedImageActions(owner)
            savedImages.set(current, imageActions)
            const result = await current.generatedImageAction(request, (image, root, check) =>
              imageActions(request, image, root, () => { guard(); check() }),
            )
            ensure(attached())
            return { result }
          }
          if (channel === 'workbench:task-images') {
            const { taskId } = taskImageRequestSchema.parse(input)
            const images = await current.taskImages(taskId)
            ensure(attached())
            return { result: taskImageSchema.array().max(24).parse(images) }
          }
          if (channel === 'workbench:execution-image') {
            const { taskId, imageId, variant } = executionImageRequestSchema.parse(input)
            ensure(attached())
            const image = await current.executionImage(taskId, imageId, variant)
            ensure(attached())
            return { result: executionImageSchema.parse(image) }
          }
          if (channel === 'workbench:code-guide') {
            const result = await current.readCodeGuide(codeGuideRequestSchema.parse(input))
            ensure(attached())
            return { result: codeGuideSchema.parse(result) }
          }
          if (channel === 'workbench:guide-learning') {
            const result = await current.guideLearning(guideLearningRequestSchema.parse(input))
            ensure(attached())
            return { result: guideOverviewSchema.parse(result) }
          }
          if (channel === 'workbench:chat-link') {
            const request = chatLinkRequestSchema.parse(input)
            const foreground = () => attached() && owner.isVisible() && !owner.isMinimized()
            if (request.op === 'open') ensure(foreground() && owner.isFocused())
            const result = await current.chatLink(request, {
              preview(path) {
                ensure(foreground() && owner.isFocused() && process.platform === 'darwin')
                owner.previewFile(path)
                previewProject = request.projectId
              },
              launch(path) {
                // The native confirmation window has just closed. Focus may
                // still be returning to the parent when macOS opens the app.
                ensure(foreground() && process.platform === 'darwin')
                return shell.openPath(path)
              },
            })
            ensure(attached())
            return { result: chatLinkResultSchema.parse(result) }
          }
          if (channel === 'workbench:browser') {
            const command = sidebarBrowserCommandSchema.parse(input)
            if (command.op === 'shareBrowser') ensure(login, '请先登录 Everon')
            // Scope changes only disconnect an existing share. Opening the
            // workbench must not initialize browser storage or the keychain.
            if (command.op === 'browserScope' && !browser) {
              return { result: { url: '', title: '', loading: false, canGoBack: false, canGoForward: false } }
            }
            if (command.op === 'services') {
              services ??= createDevServices()
              const dev = services
              const list = await current.projectServices(command.projectId, (root) =>
                dev.list(command.projectId, root),
              )
              ensure(attached() && services === dev)
              return {
                result: sidebarBrowserStateSchema.parse({
                  pageId: command.pageId,
                  url: '',
                  title: '',
                  loading: false,
                  canGoBack: false,
                  canGoForward: false,
                  services: list,
                }),
              }
            }
            if (!['bounds', 'state', 'hide', 'dispose', 'library', 'browserChoices', 'extensions', 'services', 'diagnostics','mountAgentTab','browserScope','cookieImportCancel'].includes(command.op)) {
              const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
              if (command.op === 'detachTab' && command.fromDrag) {
                // Preload already verified a release outside the tab strip.
                // Only an out-of-window drop can finish after losing focus.
                ensure(!fromMenu && owner.isVisible() && !owner.isMinimized())
                if (!owner.isFocused()) {
                  const point = screen.getCursorScreenPoint()
                  const bounds = owner.getBounds()
                  ensure(point.x < bounds.x || point.y < bounds.y ||
                    point.x >= bounds.x + bounds.width || point.y >= bounds.y + bounds.height, '请在当前窗口重新拖动网页标签')
                }
              } else if (fromMenu === true)
                ensure(owner.isVisible() && !owner.isMinimized() && !!menus?.consume(command))
              else ensure(foreground())
            }
            if (
              command.op === 'configure' &&
              command.proxy.mode === 'manual' &&
              !command.proxy.server.trim()
            )
              ensure(false, '请填写代理服务器地址')
            const page = workbenchBrowser(owner)
            const result = sidebarBrowserStateSchema.parse(await page.request(command))
            ensure(browser === page && attached())
            return { result }
          }
          if (
            channel === 'workbench:branch-change' ||
            channel === 'workbench:editor-save' ||
            channel === 'workbench:git'
          )
            ensure(owner.isVisible() && owner.isFocused() && !owner.isMinimized())
          if (channel === 'workbench:git') {
            const command = gitCommandSchema.parse(input)
            const result = await current.git(command)
            ensure(attached())
            if (command.op === 'recycle' && !result.snapshot.projects.some(p => p.id === command.projectId))
              browser?.removeProject(command.projectId)
            return { result }
          }
          if (channel === 'workbench:branches') {
            const { projectId } = branchQuerySchema.parse(input)
            const list = await current.branches(projectId)
            ensure(attached())
            return { result: branchListSchema.parse(list) }
          }
          if (channel === 'workbench:branch-change') {
            const result = await current.changeBranch(branchCommandSchema.parse(input))
            ensure(attached())
            return { result }
          }
          if (channel === 'workbench:editor-read' || channel === 'workbench:editor-save') {
            const document =
              channel === 'workbench:editor-read'
                ? await current.readDocument(editorReadSchema.parse(input))
                : await current.saveDocument(editorSaveSchema.parse(input))
            ensure(attached())
            return { result: editorDocumentSchema.parse(document) }
          }
          if (channel === 'workbench:services') {
            const request = devServiceRequestSchema.parse(input)
            if (request.op === 'register' || request.op === 'restart' || request.op === 'forget')
              ensure(attached() && owner.isVisible() && owner.isFocused() && !owner.isMinimized())
            const result = await current.terminalService(request)
            ensure(attached())
            return { result: devServiceResultSchema.parse(result) }
          }
          if (channel === 'workbench:layout') {
            current.saveLayout(workbenchLayoutSchema.parse(input))
            return { result: true }
          }
          if (channel === 'workbench:read') {
            const result = await current.review(reviewRequestSchema.parse(input))
            ensure(attached())
            return { result }
          }
          const command = terminalCommandSchema.parse(input)
          if (command.op !== 'resize') ensure(owner.isVisible() && owner.isFocused() && !owner.isMinimized())
          const result = await current.terminal(command)
          ensure(attached())
          return { result }
        } catch (error) {
          return { error: error instanceof AgentError ? error.message : '操作失败，请核对本机项目和权限' }
        }
      })
    }
    wc.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument && owner === window) logout()
    })
    wc.on('did-navigate-in-page', (_event, _url, mainFrame) => {
      if (mainFrame && owner === window && !trusted(owner)) browser?.request({ op: 'hide' })
    })
    owner.on('focus', () => {
      if (window === owner) manager?.checkModelInputs()
    })
    wc.on('render-process-gone', () => {
      if (owner !== window) return
      logout()
    })
    wc.ipc.handle('agent:command', async (event, input) => {
      try {
        const { identity, trustedFrame } = profileRequest(event)
        const command = localCommandSchema.safeParse(input).data
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        ensure(command && (command.op === 'snapshot' || foreground()))
        await closing
        ensure(trustedFrame() && (command.op === 'snapshot' || foreground()))
        const current = currentManager(identity)
        const snapshot = await current.request(command)
        if (command.op === 'remove' && manager === current && trustedFrame() &&
            !snapshot.projects.some(p => p.id === command.projectId))
          browser?.removeProject(command.projectId)
        if (previewProject && !snapshot.projects.some((p) => p.id === previewProject && p.authorized))
          closePreview()
        ensure(manager === current && trustedFrame())
        return { snapshot }
      } catch (error) {
        if (error instanceof HistoryBusyError) return { code: HISTORY_BUSY, error: error.message }
        return {
          error: error instanceof AgentError ? error.message : '本机操作未完成，请检查 Agent 与项目权限',
        }
      }
    })
    wc.ipc.handle('agent:prompt-suggestion', async (event, input) => {
      const identity = login ?? local
      const frame = event.senderFrame
      const current = manager
      const command = nativeSuggestionSchema.safeParse(input).data
      const valid = () =>
        active(identity) &&
        manager === current &&
        trusted(owner) &&
        event.sender === wc &&
        frame === wc.mainFrame
      if (!identity || !current || !command || command.userId !== identity.userId || !valid()) return null
      if (command.op === 'read' && (!owner.isVisible() || owner.isMinimized())) return null
      try {
        const result = await current.promptSuggestion(command.taskId, command.op === 'cancel')
        return valid() ? result : null
      } catch {
        return null
      }
    })
    wc.ipc.handle('agent:updates', async (event, input) => {
      try {
        const { identity, trustedFrame } = profileRequest(event)
        const cursor = localStreamCursorSchema.safeParse(input).data
        ensure(cursor && cursor.userId === identity.userId)
        await closing
        ensure(trustedFrame())
        const current = currentManager(identity)
        const update = current.updates(cursor)
        if ('snapshot' in update) {
          const snapshot = update.snapshot
          if (previewProject && !snapshot.projects.some((p) => p.id === previewProject && p.authorized))
            closePreview()
        }
        ensure(manager === current && trustedFrame())
        return update
      } catch (error) {
        return {
          error: error instanceof AgentError ? error.message : '本机操作未完成，请检查 Agent 与项目权限',
        }
      }
    })
    wc.ipc.handle('computer-use:request', async (event, input, ...extra) => {
      try {
        const identity = login
        const frame = event.senderFrame
        const trustedFrame = () =>
          !!identity &&
          trusted(owner) &&
          event.sender === wc &&
          wc.mainFrame === frame &&
          !!login &&
          login.userId === identity.userId &&
          login.sessionId === identity.sessionId &&
          login.expiresAt > Date.now() &&
          !quitting &&
          !locked &&
          !sleeping
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        ensure(identity && trustedFrame() && extra.length === 0, '请先登录 Everon')
        const command = computerUseCommandSchema.safeParse(input).data
        ensure(command, '无效的操作请求')
        if (command.op !== 'status' && command.op !== 'refresh')
          ensure(trustedFrame() && foreground(), '请在本机窗口重新点击')
        await closing
        ensure(trustedFrame(), '登录状态已变化，请重新登录')
        const current = currentManager(identity)
        if (command.op === 'settings') {
          ensure(trustedFrame() && foreground(), '请在本机窗口重新点击')
          if (process.platform === 'darwin') {
            const url =
              command.permission === 'accessibility'
                ? 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
                : 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
            await shell.openExternal(url)
            ensure(manager === current && trustedFrame(), '登录状态已变化，请重新登录')
          }
          const state = await current.computerUse({ op: 'status' })
          ensure(manager === current && trustedFrame() && state.userId === identity.userId)
          return { state: computerUseStateSchema.parse(state) }
        }
        const state = await current.computerUse(command)
        ensure(manager === current && trustedFrame() && state.userId === identity.userId)
        return { state: computerUseStateSchema.parse(state) }
      } catch (error) {
        return { error: error instanceof AgentError ? error.message : '本机操作未完成，请检查 Agent 与项目权限' }
      }
    })
    wc.ipc.handle('agent:backend-plugins', async (event, userId: unknown, raw: unknown, ...extra) => {
      try {
        const identity = login
        const frame = event.senderFrame
        const trustedFrame = () =>
          !!identity &&
          trusted(owner) &&
          event.sender === wc &&
          wc.mainFrame === frame &&
          !!login &&
          login.userId === identity.userId &&
          login.sessionId === identity.sessionId &&
          login.expiresAt > Date.now() &&
          !quitting &&
          !locked &&
          !sleeping
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        ensure(identity && trustedFrame() && extra.length === 0, '请先登录 Everon')
        ensure(userId === identity.userId, '请先登录 Everon')
        const request = backendPluginRequestSchema.parse(raw)
        if (request.op !== 'list' && request.op !== 'discard') ensure(trustedFrame() && foreground())
        await closing
        ensure(trustedFrame(), '登录状态已变化，请重新登录')
        const current = currentManager(identity)
        const result = await current.manageBackendPlugin(request)
        ensure(manager === current && trustedFrame(), '本机项目授权已变化')
        return { result: backendPluginStateSchema.parse(result) }
      } catch (error) {
        return { error: error instanceof AgentError ? error.message : '本机插件操作失败，请刷新后再试' }
      }
    })
    wc.ipc.handle('agent:discovered-mcp', async (event, input) => {
      try {
        const { identity, trustedFrame } = profileRequest(event)
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        const request = discoveredMcpRequestSchema.parse(input)
        if (request.op === 'set' || request.op === 'refresh' || request.op === 'clearCache')
          ensure(trustedFrame() && foreground())
        await closing
        ensure(trustedFrame(), '登录状态已变化，请重新登录')
        const current = currentManager(identity)
        const result = await current.manageDiscoveredMcp(request, async (title, detail, confirmSignal) => {
          ensure(trustedFrame() && foreground())
          const decision = await review!.ask(title, detail, ['启用并记住'], confirmSignal)
          if (decision === 0 && !owner.isDestroyed() && !owner.isFocused() && !confirmSignal.aborted) {
            // Closing an owned sheet restores parent focus asynchronously on macOS.
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer)
                owner.off('focus', done)
                resolve()
              }
              const timer = setTimeout(done, 500)
              owner.once('focus', done)
            })
          }
          return (
            decision === 0 &&
            !owner.isDestroyed() &&
            trustedFrame() &&
            foreground() &&
            manager === current &&
            !confirmSignal.aborted
          )
        })
        ensure(manager === current && trustedFrame(), '本机项目授权已变化')
        if (request.op === 'clearCache') {
          const cleared = await clearMcpAppData(identity.userId).then(() => true, () => false)
          if (!cleared) return { error: '部分 MCP 应用数据清理失败，请重试' }
        }
        ensure(manager === current && trustedFrame(), '本机项目授权已变化')
        return {
          result: discoveredMcpListSchema.parse({ ...result, appDataCount: mcpAppDataCount(identity.userId) }),
        }
      } catch (error) {
        return { error: error instanceof AgentError ? error.message : '本机操作未完成，请检查 Agent 与项目权限' }
      }
    })
    wc.ipc.handle('agent:local-skills', async (event, input, ...extra) => {
      try {
        const { identity, trustedFrame } = profileRequest(event)
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        ensure(extra.length === 0)
        const request = localSkillRequestSchema.parse(input)
        if (request.op === 'read' || request.op === 'configure') ensure(trustedFrame() && foreground())
        await closing
        ensure(trustedFrame(), '登录状态已变化，请重新登录')
        const current = currentManager(identity)
        const result = await current.manageGlobalSkills(request)
        ensure(
          manager === current && trustedFrame() && (request.op === 'list' || foreground()),
          '登录状态已变化，请重新登录',
        )
        return {
          result: request.op === 'read' ? localSkillDetailSchema.parse(result) : localSkillListSchema.parse(result),
        }
      } catch (error) {
        return { error: error instanceof AgentError ? error.message : '本机操作未完成，请检查本地技能与权限' }
      }
    })
    wc.ipc.handle('best-automation:request', async (event, userId, input, ...extra) => {
      try {
        const identity = login
        const frame = event.senderFrame
        const signedIn = () =>
          !!identity && trusted(owner) && event.sender === wc && wc.mainFrame === frame &&
          login?.userId === userId && identity.userId === userId &&
          login?.sessionId === identity.sessionId && login.expiresAt > Date.now() &&
          !quitting && !locked && !sleeping
        ensure(identity && signedIn() && extra.length === 0, '请先登录 Everon')
        const request = automationBridgeRequestSchema.parse(input)
        await closing
        ensure(signedIn(), '登录状态已变化，请重新登录')
        if (request.op === 'prepare')
          ensure(owner.isVisible() && owner.isFocused() && !owner.isMinimized(), '请在本机窗口重新点击')
        const current = currentManager(identity)
        const result = await current.automation(request)
        ensure(signedIn() && current === manager, '登录状态已变化，请重新登录')
        return { result: automationBridgeReplySchema.parse(result) }
      } catch (error) {
        return { error: error instanceof AgentError ? error.message : '本机订阅未完成，请检查连接和授权' }
      }
    })
    wc.ipc.handle('best-resources:request', async (event, userId, input, ...extra) => {
      try {
        const identity = login
        const frame = event.senderFrame
        const signedIn = () =>
          !!identity &&
          trusted(owner) &&
          event.sender === wc &&
          wc.mainFrame === frame &&
          !!login &&
          login.userId === identity.userId &&
          login.sessionId === identity.sessionId &&
          login.expiresAt > Date.now() &&
          !quitting &&
          !locked &&
          !sleeping
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        ensure(identity && signedIn(), '请先登录 Everon')
        ensure(extra.length === 0 && typeof userId === 'number' && userId === identity.userId, '资源请求无效')
        const request = resourceRequestSchema.parse(input)
        const lazy = request.op === 'list' || request.op === 'location'
        ensure(lazy || resources !== undefined, '资源尚未就绪，请稍后重试')
        await closing
        ensure(signedIn(), '登录状态已变化，请重新登录')
        if (request.op === 'reveal' || request.op === 'chooseFolder' || request.op === 'resetFolder') {
          ensure(foreground(), '请在本机窗口重新点击')
        }
        const store =
          resources ??
          (resources = createLibrary(
            app.getPath('documents'),
            app.getPath('userData'),
            createHash('sha256')
              .update(JSON.stringify([api, identity.userId]))
              .digest('hex'),
            () => {
              if (window && trusted(window)) window.webContents.send('best-resources:changed')
            },
          ))
        ensure(resources === store, '资源状态已变化，请重试')
        const result = await store.request(request, async () => {
          ensure(signedIn() && resources === store, '登录状态已变化，请重新登录')
          const picked = await dialog.showOpenDialog(owner, {
            title: '选择资料目录',
            buttonLabel: '使用此文件夹',
            properties: ['openDirectory', 'createDirectory'],
          })
          ensure(signedIn() && resources === store, '登录状态已变化，请重新登录')
          if (picked.canceled) return undefined
          return picked.filePaths[0]
        })
        ensure(signedIn(), '登录状态已变化，请重新登录')
        ensure(resources === store, '资源状态已变化，请重试')
        if (request.op === 'reveal') {
          ensure(foreground(), '请在本机窗口重新点击')
          const opened = await shell.openPath(store.root)
          ensure(!opened, '无法打开资源目录')
        }
        return { result: resourceReplySchema.parse(result) }
      } catch (error) {
        const allowed = new Set([
          '迁移已完成，拒绝重复迁移',
          '文件已被修改，请刷新后重试',
          '资源已被外部修改，请刷新后重试',
          '资源版本已过期，请刷新后重试',
          '目录版本已过期，请刷新后重试',
          '文件超过 4 MiB 限制',
          '文本超过 32768 字符限制',
          '资料目录当前不可用，请检查磁盘或重新选择目录',
          '所选目录不安全，请选择其他文件夹',
          '所选目录无法使用，请选择其他文件夹',
          '目标目录属于其他账户，拒绝覆盖',
          '源目录与目标目录不能相同或互相嵌套',
          '已保存的工作区位置不可用，请检查磁盘或重新选择',
          '请选择专用空文件夹，当前目录已包含其他文件',
          '不支持符号链接，请移除后重试',
          '不支持硬链接文件，请移除后重试',
        ])
        return {
          error:
            error instanceof AgentError
              ? error.message
              : error instanceof Error && allowed.has(error.message)
                ? error.message
                : '资源操作失败，请稍后重试',
        }
      }
    })

    wc.ipc.handle('best-cloud-files:save', async (event, id, ...extra) => {
      try {
        const identity = login
        const frame = event.senderFrame
        const signedIn = () =>
          !!identity &&
          trusted(owner) &&
          event.sender === wc &&
          wc.mainFrame === frame &&
          !!login &&
          login.userId === identity.userId &&
          login.sessionId === identity.sessionId &&
          login.expiresAt > Date.now() &&
          !quitting &&
          !locked &&
          !sleeping
        const foreground = () => owner.isVisible() && owner.isFocused() && !owner.isMinimized()
        const guard = () => ensure(signedIn() && foreground(), '请在本机窗口重新点击')
        ensure(api && identity && signedIn(), '请先登录 Everon')
        ensure(foreground() && extra.length === 0, '请在本机窗口重新点击')
        await closing
        guard()
        const save = createCloudFileSaver(api, {
          valid: signedIn,
          foreground,
          owner: () => owner,
          accessToken: () => {
            ensure(signedIn())
            return login?.accessToken
          },
        })
        const saved = await save(id)
        ensure(signedIn(), '登录状态已变化，请重新登录')
        return { saved }
      } catch (error) {
        return {
          error: error instanceof AgentError ? error.message : '云文件保存失败，请稍后重试',
        }
      }
    })
    owner.once('closed', () => {
      if (window !== owner) return
      window = undefined
      review = undefined
      logout()
    })
  }
  // Drop authorizations and active processes on lock. A still-valid login can
  // start with a fresh, empty manager on unlock, never a replayed task.
  function wake() {
    if (login && login.expiresAt > Date.now() && !quitting) {
      if (window && trusted(window)) window.webContents.send('computer-use:resume')
      activate(login)
    } else if (active(local)) notify()
  }
  const suspend = () => {
    sleeping = true
    release()
  }
  const resume = () => {
    sleeping = false
    wake()
  }
  const lock = () => {
    locked = true
    release()
  }
  const unlock = () => {
    locked = false
    wake()
  }
  powerMonitor.on('suspend', suspend)
  powerMonitor.on('resume', resume)
  powerMonitor.on('lock-screen', lock)
  powerMonitor.on('unlock-screen', unlock)
  async function pluginHost(request: PluginWorkspaceRequest) {
    const identity = login
    const owner = window
    const valid = () =>
      !quitting && !locked && !sleeping && !!identity &&
      login?.userId === identity.userId && login?.sessionId === identity.sessionId &&
      identity.expiresAt > Date.now() && !!owner && window === owner &&
      !owner.isDestroyed() && !owner.webContents.isDestroyed()
    ensure(
      identity &&
        (request.target.userId === identity.userId && request.sessionId === identity.sessionId) &&
        valid(),
      '请先登录 Everon',
    )
    const check = () => {
      ensure(valid(), '登录状态已变化，请重新登录')
      request.check()
    }
    await closing
    check()
    ensure(identity, '请先登录 Everon')
    const current = currentManager(identity)
    const result = await current.pluginHost(request)
    check()
    ensure(manager === current && valid(), '本机项目授权已变化')
    return result
  }
  return {
    attach,
    observe,
    pluginHost,
    async visualization(taskId: string, index: number) {
      const current = manager
      const valid = () => !!window && trusted(window) && active(login ?? local) && manager === current
      ensure(current && valid())
      const html = await current.visualization(taskId, index)
      ensure(valid())
      return html
    },
    async stop() {
      quitting = true
      powerMonitor.off('suspend', suspend)
      powerMonitor.off('resume', resume)
      powerMonitor.off('lock-screen', lock)
      powerMonitor.off('unlock-screen', unlock)
      logout()
      clearTimeout(changed)
      await closing
    },
  }
}
