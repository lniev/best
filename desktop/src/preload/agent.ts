/// <reference lib="dom" />
import { contextBridge, ipcRenderer } from 'electron'
import type { LocalAgentBridge } from '@best/desktop-sdk'
import { isCopyText } from '../shared/clipboard'
import { HISTORY_BUSY } from '../shared/local-profile'
import type { AutomationBridge, ResourceBridge } from '@best/contracts'

if (
  process.isMainFrame &&
  (location.origin === 'https://best.invalid' || /^http:\/\/127\.0\.0\.1:\d+$/.test(location.origin))
) {
  // xterm mixes typed input with automatic replies. Bind every input to the
  // exact terminal receiving a trusted keyboard, composition or paste event.
  let captured: { field: HTMLTextAreaElement; at: number; composition: boolean } | undefined
  function capture(event: Event) {
    const field = event.target
    if (
      !event.isTrusted ||
      !(field instanceof HTMLTextAreaElement) ||
      !field.matches('.best-interactive-terminal .xterm-helper-textarea')
    )
      return
    const current = { field, at: performance.now(), composition: event.type === 'compositionend' }
    captured = current
    setTimeout(
      () => {
        if (captured === current) captured = undefined
      },
      current.composition ? 60 : 0,
    )
  }
  for (const event of ['keydown', 'keypress', 'input', 'compositionend', 'paste'])
    window.addEventListener(event, capture, true)
  // Only an actual click (including keyboard activation) on the matching
  // live approval button can answer this request. Consume the gesture once.
  let decision: { id: string; choice: string; network: boolean } | { id: string; answer: 'submit' | 'cancel' } | undefined
  window.addEventListener(
    'click',
    (event) => {
      decision = undefined
      if (!event.isTrusted || !(event.target instanceof Element)) return
      const button = event.target.closest<HTMLButtonElement>(
        'button[data-approval-id][data-approval-choice], button[data-question-id][data-question-action]',
      )
      if (!button || button.disabled || !button.getClientRects().length) return
      const { approvalId: id, approvalChoice: choice, approvalNetwork: network, questionId, questionAction } = button.dataset
      if (questionId) {
        if (id || (questionAction !== 'submit' && questionAction !== 'cancel')) return
        decision = { id: questionId, answer: questionAction }
      } else {
        if (!id || !choice || (network !== undefined && network !== 'allow' && network !== 'deny')) return
        decision = { id, choice, network: network === 'allow' }
      }
      const pending = decision
      setTimeout(() => {
        if (decision === pending) decision = undefined
      }, 0)
    },
    true,
  )
  let cuaDecision: { id: string; choice: number | null } | undefined
  window.addEventListener(
    'click',
    (event) => {
      cuaDecision = undefined
      if (!event.isTrusted || !(event.target instanceof Element)) return
      const button = event.target.closest<HTMLButtonElement>('button[data-cua-id][data-cua-choice]')
      if (!button || button.disabled || !button.getClientRects().length) return
      const { cuaId: id, cuaChoice: choice } = button.dataset
      if (!id || !choice || (choice !== 'deny' && !/^[0-7]$/.test(choice))) return
      const pending = { id, choice: choice === 'deny' ? null : Number(choice) }
      cuaDecision = pending
      setTimeout(() => {
        if (cuaDecision === pending) cuaDecision = undefined
      }, 0)
    },
    true,
  )
  function userAction() {
    if (!navigator.userActivation.isActive || !document.hasFocus()) throw new Error('请在本机窗口重新点击')
  }
  // A long pointer drag can outlive userActivation. Only the matching
  // browser tab's trusted release can detach it, once in this event turn.
  let pressedTab: { id: string; pointer: number; x: number; y: number } | undefined
  let drop: { id: string } | undefined
  function tabAt(target: EventTarget | null) {
    return target instanceof Element
      ? target.closest<HTMLElement>('[data-browser-tab-id]')?.dataset.browserTabId
      : undefined
  }
  window.addEventListener('pointerdown', event => {
    if (!event.isTrusted || !event.isPrimary) return
    drop = undefined
    const id = event.button === 0 && document.hasFocus() && tabAt(event.target)
    pressedTab = id ? { id, pointer: event.pointerId, x: event.clientX, y: event.clientY } : undefined
  }, true)
  window.addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'Escape') pressedTab = undefined
  }, true)
  window.addEventListener('blur', () => { pressedTab = undefined })
  window.addEventListener('pointercancel', () => { pressedTab = undefined }, true)
  window.addEventListener('lostpointercapture', event => {
    if (event.pointerId === pressedTab?.pointer) pressedTab = undefined
  }, true)
  window.addEventListener('pointerup', event => {
    if (!event.isTrusted || !pressedTab || pressedTab.pointer !== event.pointerId) return
    const { id, x, y } = pressedTab
    pressedTab = undefined
    if (event.button !== 0 || id !== tabAt(event.target) ||
      Math.hypot(event.clientX - x, event.clientY - y) < 6) return
    // Reordering and releases on the tab bar never authorize a new window.
    if (document.elementFromPoint(event.clientX, event.clientY)?.closest('[data-tool-tab-bar]')) return
    const gesture = { id }
    drop = gesture
    setTimeout(() => { if (drop === gesture) drop = undefined }, 0)
  }, true)
  // Chromium activation can last for several seconds. Limit the native write
  // to the dispatch of a copy control, including keyboard-activated menu items.
  let copyGesture: object | undefined
  function captureCopy(event: MouseEvent | KeyboardEvent) {
    if (!event.isTrusted) return
    copyGesture = undefined
    if ('key' in event && (event.repeat || (event.key !== 'Enter' && event.key !== ' '))) return
    if (!(event.target instanceof Element)) return
    const control = event.target.closest('button[data-best-copy-text], [role="menuitem"][data-best-copy-text]')
    if (!control || !control.getClientRects().length || control.matches(':disabled,[aria-disabled="true"]')) return
    const gesture = {}
    copyGesture = gesture
    setTimeout(() => {
      if (copyGesture === gesture) copyGesture = undefined
    }, 0)
  }
  window.addEventListener('click', captureCopy, true)
  window.addEventListener('keydown', captureCopy, true)
  const bridge: LocalAgentBridge = {
    async copyText(text) {
      const gesture = copyGesture
      copyGesture = undefined
      userAction()
      if (!gesture || !isCopyText(text)) throw new Error('请重新点击复制')
      if (await ipcRenderer.invoke('workbench:copy-text', text) !== true) throw new Error('复制失败')
    },
    startup: () => ipcRenderer.invoke('agent:startup'),
    async openLocal() {
      const result = await ipcRenderer.invoke('agent:open-local')
      if (result === HISTORY_BUSY) throw new Error(HISTORY_BUSY)
      return result === true
    },
    promptSuggestion: input => ipcRenderer.invoke('agent:prompt-suggestion', input),
    async codexThreadState(input) {
      const reply = await ipcRenderer.invoke('workbench:codex-thread-state', input)
      return reply.result ?? 'unknown'
    },
    async request(command) {
      if (command.op !== 'snapshot') userAction()
      if (command.op === 'decide' || command.op === 'answerQuestions') {
        const click = decision
        decision = undefined
        if (command.op === 'answerQuestions') {
          if (click?.id !== command.approvalId || !('answer' in click) ||
              click.answer !== (command.answers === null ? 'cancel' : 'submit'))
            throw new Error('请在当前会话的追问卡片中回答')
        } else if (click?.id !== command.approvalId || !('choice' in click) ||
          click.choice !== command.choice || click.network !== (command.network === true))
          throw new Error('请在当前会话的确认卡片中选择')
      }
      const reply = await ipcRenderer.invoke('agent:command', command)
      if (command.op === 'snapshot' && reply.code === HISTORY_BUSY) throw new Error(HISTORY_BUSY)
      if (reply.error) throw new Error(reply.error)
      return reply.snapshot
    },
    async updates(cursor) {
      const reply = await ipcRenderer.invoke('agent:updates', cursor)
      if (reply?.error) throw new Error(reply.error)
      if (reply && reply.batch) return { batch: reply.batch }
      if (reply && reply.snapshot) return { snapshot: reply.snapshot }
      throw new Error('本机操作未完成，请检查 Agent 与项目权限')
    },
    onChange(callback) {
      const refresh = () => callback()
      ipcRenderer.on('agent:changed', refresh)
      return () => {
        ipcRenderer.removeListener('agent:changed', refresh)
      }
    },
    async taskImages(taskId) {
      const reply = await ipcRenderer.invoke('workbench:task-images', { taskId })
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async generatedImageAction(input) {
      userAction()
      const reply = await ipcRenderer.invoke('workbench:generated-image-action', input)
      if (reply.error) throw new Error(reply.error)
      return reply.result === true
    },
    async recoverArtifacts(taskId) {
      const reply = await ipcRenderer.invoke('workbench:recover-artifacts', { taskId })
      if (reply.error) throw new Error(reply.error)
    },
    async executionImage(taskId, imageId, variant) {
      const reply = await ipcRenderer.invoke('workbench:execution-image', { taskId, imageId, variant })
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async readCodeGuide(request) {
      const { projectId, conversationId, taskId, guideId } = request
      const reply = await ipcRenderer.invoke('workbench:code-guide', {
        projectId,
        conversationId,
        taskId,
        guideId,
      })
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async guideLearning(request) {
      const reply = await ipcRenderer.invoke('workbench:guide-learning', request)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async chatLink(request) {
      if (request.op !== 'inspect') userAction()
      const reply = await ipcRenderer.invoke('workbench:chat-link', request)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async review(request) {
      const reply = await ipcRenderer.invoke('workbench:read', request)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async searchContext(projectId, query) {
      const reply = await ipcRenderer.invoke('workbench:read', { op: 'search', projectId, query })
      if (reply.error) throw new Error(reply.error)
      return reply.result.entries
    },
    ...(process.platform === 'darwin' && process.argv.includes('--best-project-files') && {
      async projectFiles(input: import('@best/contracts').CloudProjectRequest) {
        const reply = await ipcRenderer.invoke('workbench:project-files', input)
        if (reply.error) throw new Error(reply.error)
      },
    }),
    async branches(projectId) {
      const reply = await ipcRenderer.invoke('workbench:branches', { projectId })
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async changeBranch(command) {
      userAction()
      const reply = await ipcRenderer.invoke('workbench:branch-change', command)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async git(command) {
      userAction()
      const reply = await ipcRenderer.invoke('workbench:git', command)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async readDocument(request) {
      const reply = await ipcRenderer.invoke('workbench:editor-read', request)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async saveDocument(request) {
      userAction()
      const reply = await ipcRenderer.invoke('workbench:editor-save', request)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async saveLayout(layout) {
      const reply = await ipcRenderer.invoke('workbench:layout', layout)
      if (reply.error) throw new Error(reply.error)
    },
    async browser(command) {
      if (command.op === 'detachTab' && command.fromDrag) {
        const gesture = drop
        drop = undefined
        if (!gesture || gesture.id !== command.pageId) throw new Error('请重新拖动网页标签')
        const reply = await ipcRenderer.invoke('workbench:browser', command)
        if (reply.error) throw new Error(reply.error)
        return reply.result
      }
      const menuOps = [
        'openInBrowser', 'forgetBrowser', 'hardReload', 'zoom', 'pick', 'cancelPick',
        'shareBrowser', 'feedback', 'cancelFeedback', 'close',
        'navigate',
        'configure',
        'clearHistory',
        'download',
        'removeBookmark',
        'devTools',
        'installExtension',
        'manageExtension',
        'reload',
      ]
      let fromMenu = false
      if (
        ![
          'bounds',
          'mountAgentTab',
          'browserScope',
          'hide',
          'state',
          'dispose',
          'library',
          'browserChoices',
          'extensions',
          'services',
          'diagnostics',
        ].includes(command.op)
      ) {
        try {
          userAction()
        } catch (error) {
          // The native menu owns the click, so the opener may have no
          // activation left. Only Main can redeem the matching page's click.
          const listing = command.op === 'cookieSources' && !!command.pageId
          if (!listing && !menuOps.includes(command.op)) throw error
          fromMenu = true
        }
      }
      const reply = fromMenu
        ? await ipcRenderer.invoke('workbench:browser', command, true)
        : await ipcRenderer.invoke('workbench:browser', command)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    onBrowser(callback, pageId) {
      const emit = (_event: Electron.IpcRendererEvent, state: Parameters<typeof callback>[0]) => {
        if (state.pageId === pageId) callback(state)
      }
      ipcRenderer.on('workbench:browser-state', emit)
      return () => ipcRenderer.removeListener('workbench:browser-state', emit)
    },
    async terminal(command) {
      if (command.op === 'input') {
        const source = captured
        const host = source?.field.closest<HTMLElement>('.best-interactive-terminal')
        if (
          !source ||
          !host ||
          !document.hasFocus() ||
          document.activeElement !== source.field ||
          host.dataset.projectId !== command.projectId ||
          host.dataset.terminalId !== command.terminalId ||
          performance.now() - source.at > (source.composition ? 60 : 32)
        )
          throw new Error('请在当前终端输入')
        captured = undefined
      } else if (command.op !== 'resize' && command.op !== 'activate') userAction()
      const reply = await ipcRenderer.invoke('workbench:pty', command)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    async services(request) {
      if (request.op === 'register' || request.op === 'restart' || request.op === 'forget') userAction()
      const reply = await ipcRenderer.invoke('workbench:services', request)
      if (reply.error) throw new Error(reply.error)
      return reply.result
    },
    onTerminal(callback) {
      const emit = (_event: Electron.IpcRendererEvent, data: Parameters<typeof callback>[0]) => callback(data)
      ipcRenderer.on('workbench:output', emit)
      return () => {
        ipcRenderer.removeListener('workbench:output', emit)
      }
    },
    backends: {
      async request(input, userId) {
        if (input.op !== 'list' && input.op !== 'discard') userAction()
        const reply = await ipcRenderer.invoke('agent:backend-plugins', userId, input)
        if (reply.error) throw new Error(reply.error)
        return reply.result
      },
    },
    skills: {
      async list() {
        const reply = await ipcRenderer.invoke('agent:local-skills', { op: 'list' })
        if (reply?.error) throw new Error('无法读取本机技能列表')
        return reply.result
      },
      async read(id, revision) {
        userAction()
        const reply = await ipcRenderer.invoke('agent:local-skills', { op: 'read', id, revision })
        if (reply?.error) throw new Error('无法读取本机技能内容')
        return reply.result
      },
      async configure(id, revision, enabled, autoTrigger) {
        userAction()
        const reply = await ipcRenderer.invoke('agent:local-skills', {
          op: 'configure',
          id,
          revision,
          enabled,
          autoTrigger,
        })
        if (reply?.error) throw new Error('无法更新本机技能设置，请刷新后重试')
        return reply.result
      },
    },
    computerUse: {
      async request(command) {
        if (command.op !== 'status' && command.op !== 'refresh' && !(command.op === 'decide' && command.choice === null)) userAction()
        if (command.op === 'decide') {
          const click = cuaDecision
          cuaDecision = undefined
          if (command.choice !== null) {
            if (
              click?.id !== command.id ||
              click.choice !== command.choice ||
              !navigator.userActivation.isActive ||
              !document.hasFocus()
            )
              throw new Error('请在当前确认卡片中选择')
          }
        }
        const reply = await ipcRenderer.invoke('computer-use:request', command)
        if (reply?.error) throw new Error(reply.error)
        return reply.state
      },
      subscribe(listener) {
        const emit = (_event: Electron.IpcRendererEvent, state: Parameters<typeof listener>[0]) => listener(state)
        ipcRenderer.on('computer-use:changed', emit)
        return () => {
          ipcRenderer.removeListener('computer-use:changed', emit)
        }
      },
      onLifecycle(listener) {
        const reset = () => listener('reset')
        const resume = () => listener('resume')
        ipcRenderer.on('computer-use:reset', reset)
        ipcRenderer.on('computer-use:resume', resume)
        return () => {
          ipcRenderer.removeListener('computer-use:reset', reset)
          ipcRenderer.removeListener('computer-use:resume', resume)
        }
      },
    },
  }
  contextBridge.exposeInMainWorld('bestLocalAgent', bridge)
  const automations: AutomationBridge = {
    async request(userId, input) {
      if (input.op === 'prepare') userAction()
      const reply = await ipcRenderer.invoke('best-automation:request', userId, input)
      if (reply?.error) throw new Error(reply.error)
      return reply.result
    },
  }
  contextBridge.exposeInMainWorld('bestAutomations', automations)
  const resourceBridge: ResourceBridge = {
    async request(userId, input) {
      if (!process.isMainFrame) throw new Error('资源请求无效')
      if (
        input.op === 'remove' ||
        input.op === 'reveal' ||
        input.op === 'chooseFolder' ||
        input.op === 'resetFolder'
      ) {
        if (!document.hasFocus()) throw new Error('请在本机窗口重新点击')
        userAction()
      }
      const reply = await ipcRenderer.invoke('best-resources:request', userId, input)
      if (reply?.error) throw new Error(reply.error)
      return reply.result
    },
    onChange(listener) {
      const handler = () => listener()
      ipcRenderer.on('best-resources:changed', handler)
      return () => ipcRenderer.removeListener('best-resources:changed', handler)
    },
  }
  contextBridge.exposeInMainWorld('bestResourceSpace', resourceBridge)
  contextBridge.exposeInMainWorld('bestCloudFiles', {
    async save(id: string): Promise<boolean> {
      if (!process.isMainFrame || !document.hasFocus()) throw new Error('请在本机窗口重新点击')
      userAction()
      if (typeof id !== 'string') throw new Error('云文件标识无效')
      const reply = await ipcRenderer.invoke('best-cloud-files:save', id)
      if (reply?.error) throw new Error('无法保存云文件，请稍后重试')
      return reply?.saved === true
    },
  })
  contextBridge.exposeInMainWorld('bestMcpDiscovery', {
    async request(input: unknown) {
      if (
        typeof input === 'object' &&
        input !== null &&
        (input as { op?: unknown }).op !== 'list'
      )
        userAction()
      const reply = await ipcRenderer.invoke('agent:discovered-mcp', input)
      if (reply?.error) throw new Error(String(reply.error))
      return reply.result
    },
  })
}
