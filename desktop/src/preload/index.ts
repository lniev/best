/// <reference lib="dom" />
import { contextBridge, ipcRenderer } from 'electron'
import type { ServicePresentation } from '../main/local-host/prompt'
import { renderServiceCard } from './service-card'
import { applyReviewStyle, createIcon, isCommandLog, isDangerousLabel, isLongLabel } from './review-style'

if (process.isMainFrame && location.origin === 'https://best.invalid') {
  contextBridge.exposeInMainWorld('bestLocalMcp', {
    async openLocalManager(...args: unknown[]) {
      if (args.length || !navigator.userActivation.isActive || !document.hasFocus()) throw new Error('操作不可用')
      if (await ipcRenderer.invoke('local:manage') !== true) throw new Error('操作不可用')
    },
    async listLocalMcpTools(...args: unknown[]) {
      if (args.length) throw new Error('操作不可用')
      return ipcRenderer.invoke('local:directory')
    },
  })
}

// A separate ephemeral modal. No bridge into its page world. Only fixed text
// and indices for the live prompt pass through this WebContents' private IPC.
if (process.isMainFrame && location.protocol === 'data:') {
  window.addEventListener('DOMContentLoaded', () => {
    ipcRenderer.once('review:content', (_event, title: string, detail: string, choices: string[], service: ServicePresentation | undefined, light: boolean) => {
      applyReviewStyle(light)

      let active = false
      let allowAfter = Infinity
      const decide = (index: number) => {
        if (!active || !document.hasFocus() || !navigator.userActivation.isActive) return
        if (index >= 0 && performance.now() < allowAfter) return
        active = false
        ipcRenderer.send('review:decision', index)
      }

      document.documentElement.lang = 'zh-CN'
      const heading = document.createElement('h1')
      heading.textContent = title

      const text = document.createElement('pre')
      text.className = 'review-text'
      text.textContent = detail
      text.tabIndex = 0
      text.setAttribute('aria-label', service ? '启动命令' : '操作详情')
      if (!service && isCommandLog(detail)) text.setAttribute('data-code', '')

      const actions = document.createElement('footer')
      const cancel = document.createElement('button')
      cancel.className = 'ev-button ev-button-outline review-cancel'
      cancel.textContent = '取消'
      cancel.addEventListener('click', event => {
        if (event.isTrusted) decide(-1)
      })
      actions.append(cancel)

      if (service) {
        renderServiceCard(heading, text, service, detail)
      } else {
        const head = document.createElement('header')
        const titleBox = document.createElement('div')
        titleBox.className = 'review-title'
        titleBox.append(heading)
        head.append(createIcon(choices.length === 1 && isDangerousLabel(choices[0]) ? 'danger' : 'normal'), titleBox)
        document.body.append(head, text)
      }

      const list = choices.length > 2 || choices.some(isLongLabel) || choices.join('').length > 21
      const options = list ? document.createElement('ul') : actions
      if (list) {
        options.className = 'review-choices'
      }
      for (const [i, label] of choices.entries()) {
        const button = document.createElement('button')
        button.textContent = label
        button.className = isDangerousLabel(label)
          ? 'ev-button ev-button-destructive review-danger'
          : list ? 'ev-button ev-button-outline' : 'ev-button ev-button-primary'
        button.addEventListener('click', event => {
          if (event.isTrusted) decide(i)
        })
        const item = list ? document.createElement('li') : button
        if (list) item.append(button)
        options.append(item)
      }
      if (list) document.body.append(options)
      document.body.append(actions)

      window.addEventListener('keydown', event => {
        // Chrome 的 Escape 键盘事件不产生 user activation，不能走 decide(-1)。
        if (event.isTrusted && event.key === 'Escape' && document.hasFocus()) {
          event.preventDefault()
          window.close()
        }
      })
      ipcRenderer.once('review:visible', () => {
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (document.visibilityState !== 'visible' || !document.hasFocus() ||
            !text.getBoundingClientRect().height) return window.close()
          cancel.focus({ preventScroll: true })
          ipcRenderer.send('review:shown')
          allowAfter = performance.now() + 450
          active = true
        }))
      })
      ipcRenderer.send('review:rendered', Math.ceil(document.body.getBoundingClientRect().height))
    })
    ipcRenderer.send('review:ready')
  }, { once: true })
}
