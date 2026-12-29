import type { LocalCommand } from '../../shared/local-plugins'
import { localOrigin } from '../config'
import type { NativeAction } from './native'
import { verified } from './task-result'

const claims = new WeakMap<NativeAction, LocalCommand['action']>()

export function foreground({ owner, frame, signal }: NativeAction) {
  return verified(() => {
    const wc = owner.webContents
    return (
      !signal.aborted &&
      !owner.isDestroyed() &&
      owner.isVisible() &&
      owner.isFocused() &&
      !owner.isMinimized() &&
      !wc.isDestroyed() &&
      !wc.isLoadingMainFrame() &&
      wc.mainFrame === frame &&
      !frame.isDestroyed() &&
      !frame.detached &&
      frame.parent === null &&
      frame.origin === localOrigin &&
      frame.url.split('#', 1)[0] === localOrigin + '/' &&
      !frame.url.startsWith(localOrigin + '/#/login')
    )
  })
}

// J12 filters untrusted clicks inside the isolated control. Independently
// match one recent Main input on this window, before awaiting any login I/O.
export function trackInput(action: NativeAction) {
  const { owner, signal } = action
  const wc = owner.webContents
  let input: { at: number } | undefined
  let generation = 0
  function reset() {
    input = undefined
    generation++
  }
  function mark() {
    reset()
    if (foreground(action)) input = { at: performance.now() }
  }
  function keyboard(_event: unknown, key: Electron.Input) {
    if (key.type === 'keyDown') {
      if (!key.isAutoRepeat && (key.key === 'Enter' || key.key === ' ')) mark()
      else reset()
    }
  }
  function mouse(_event: unknown, event: Electron.MouseInputEvent) {
    if (event.type === 'mouseUp' && event.button === 'left') mark()
    else if (event.type === 'mouseDown') reset()
  }
  wc.on('before-input-event', keyboard)
  wc.on('before-mouse-event', mouse)
  owner.on('blur', reset)
  owner.on('hide', reset)
  signal.addEventListener(
    'abort',
    () => {
      reset()
      claims.delete(action)
      wc.off('before-input-event', keyboard)
      wc.off('before-mouse-event', mouse)
      owner.off('blur', reset)
      owner.off('hide', reset)
    },
    { once: true },
  )
  return (command: LocalCommand) => {
    const token = input
    const version = generation
    const consume = command.action !== 'read' && command.action !== 'leave'
    if (consume) input = undefined
    let used = false
    return <T>(dispatch: () => T) => {
      if (
        !used &&
        consume &&
        token &&
        version === generation &&
        performance.now() - token.at <= 1500 &&
        foreground(action)
      ) {
        claims.set(action, command.action)
      }
      used = true
      try {
        return dispatch()
      } finally {
        claims.delete(action)
      }
    }
  }
}

export function takeInput(action: NativeAction, intent: LocalCommand['action']) {
  const issued = claims.get(action)
  claims.delete(action)
  return issued === intent && foreground(action)
}
