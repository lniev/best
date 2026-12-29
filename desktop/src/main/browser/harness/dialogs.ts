import type { WebContents } from 'electron'
import { BrowserError } from './backend'

type NativeDialog = {
  frame: Electron.WebFrameMain
  dialogType: 'alert' | 'confirm' | 'prompt'
  messageText: string
}
type Answer = (accepted: boolean, input: string) => void

// Electron 45 lib/browser/api/web-contents.ts handles JS dialogs before CDP can
// answer when disableDialogs is set. Isolate the version-specific adapter to
// this guest and this turn. Keep Electron's default-deny if its contract changes.
export function guestDialogs(wc: WebContents, check: () => void, clean: (message: string) => string) {
  const emitter: NodeJS.EventEmitter = wc
  const event = '-run-dialog'
  const original = emitter.listeners(event) as ((info: NativeDialog, reply: Answer) => void)[]
  let pending: { message: string; reply: Answer } | undefined
  let timer: NodeJS.Timeout | undefined
  const cancel = () => {
    clearTimeout(timer)
    const prior = pending
    pending = undefined
    if (prior && !wc.isDestroyed()) prior.reply(false, '')
  }
  function onDialog(info: NativeDialog, reply: Answer) {
    if (typeof reply !== 'function') return
    try {
      check()
      if (!pending && info?.frame === wc.mainFrame && ['alert', 'confirm', 'prompt'].includes(info.dialogType)) {
        pending = { message: info.dialogType + ' ' + clean(info.messageText), reply }
        timer = setTimeout(cancel, 20000)
        return
      }
    } catch {
      /* never approve a dialog from a stale document */
    }
    reply(false, '')
  }
  const installed = process.versions.electron?.startsWith('45.') && original.length === 1
  if (installed) {
    emitter.removeListener(event, original[0])
    emitter.on(event, onDialog)
    emitter.on('-cancel-dialogs', cancel)
  }
  return {
    message: () => pending?.message,
    answer(accept: boolean) {
      check()
      if (!pending) throw new BrowserError('弹窗已关闭。')
      const { reply } = pending
      pending = undefined
      clearTimeout(timer)
      reply(accept, '')
    },
    dispose() {
      if (!installed) return
      emitter.removeListener(event, onDialog)
      emitter.removeListener('-cancel-dialogs', cancel)
      if (!wc.isDestroyed()) emitter.on(event, original[0])
      cancel()
    },
  }
}
