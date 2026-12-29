import { MessageChannelMain } from 'electron'
import type { DisplayPage, SaveOutcome } from '../../renderer/src/document-diff/session'
import { localOrigin } from '../config'
import type { Stop } from './index'
import type { DiffCursor, DiffPage, DiffSession, TrustedDiff } from './projection'
import { saveDiff, type SaveAuthority, type SaveRequest } from './save-diff'
import { deferred } from './transport'

// Structural subset of the trusted local task's result. Never send it to a frame.
export type DiffAccess = Readonly<{
  diff: TrustedDiff
  signal: AbortSignal
  current(): boolean
  register(
    session: DiffSession,
    action: 'view' | 'save',
    current: () => boolean,
    closed: Promise<Stop>,
  ): (() => void) | undefined
}>
export type DiffSave = Readonly<SaveAuthority & { signal: AbortSignal; originals: SaveRequest['originals'] }>
export type DiffView = Readonly<{ close(): Promise<Stop>; closed: Promise<Stop> }>

const occupied = new WeakSet<Electron.WebContents>()
const openings = new WeakSet<AbortSignal>()
const closed = Object.freeze({ state: 'closed' } as const)
const blocked = Object.freeze({ state: 'blocked' } as const)

function display({ header, rows, next }: DiffPage): DisplayPage {
  const { changes, originalLines, revisionLines, originalChangedLines, revisionChangedLines } = header
  return {
    header: { changes, originalLines, revisionLines, originalChangedLines, revisionChangedLines },
    rows: rows.map(({ change, kind, original, revision, side, line, continued, text, ending }) => ({
      change,
      kind,
      original: { after: original.after, count: original.count },
      revision: { after: revision.after, count: revision.count },
      side,
      line,
      continued,
      text,
      ending,
    })),
    hasNext: next !== null,
  }
}

function checked(test: () => boolean) {
  try {
    return test() === true
  } catch {
    return false
  }
}

// Only the owner can furnish original identities and consume a fresh native
// gesture. A port message is an intent, never permission to write.
async function saveCurrent(access: DiffAccess, save: DiffSave, life: AbortSignal, visible: () => boolean) {
  const authorization = save.signal
  if (authorization.aborted) return 'refused'
  const action = new AbortController()
  const session = Object.freeze({ signal: AbortSignal.any([life, authorization, action.signal]) })
  const request = Object.freeze({ result: access.diff, session, originals: save.originals })
  const proof = deferred<Stop>()
  const current = () =>
    checked(
      () =>
        !session.signal.aborted &&
        save.signal === authorization &&
        visible() &&
        save.current(request) &&
        visible() &&
        save.signal === authorization &&
        !session.signal.aborted,
    )
  let release: (() => void) | undefined
  let fenced = false
  function fence() {
    if (fenced) return
    fenced = true
    try {
      save.block(request)
    } catch {
      // The local action and the registered cleanup proof stay blocked.
    }
  }
  let cleanup: Stop = closed
  let state: SaveOutcome = 'refused'
  try {
    release = access.register(session, 'save', current, proof.promise)
    if (release && current()) {
      const outcome = await saveDiff(request, {
        current: (r) => r === request && current(),
        claim: (r) => (r === request && current() ? save.claim(r) : null),
        block: fence,
      })
      cleanup = outcome.cleanup
      state = outcome.state
    }
  } catch {
    cleanup = blocked
  } finally {
    action.abort()
    try {
      release?.()
    } catch {
      cleanup = blocked
    }
    if (cleanup.state !== 'closed') fence()
    proof.resolve(cleanup)
  }
  return cleanup.state === 'closed' ? state : 'unknown'
}

export function openDiffView(
  owner: Electron.BrowserWindow,
  access: DiffAccess,
  signal: AbortSignal,
  save: DiffSave | null,
  onReturn: () => void,
): DiffView | null {
  if (owner.isDestroyed() || signal.aborted || openings.has(signal)) return null
  const wc = owner.webContents
  if (wc.isDestroyed() || occupied.has(wc) || wc.isLoadingMainFrame()) return null
  const frame = wc.mainFrame
  const url = frame.url
  // Best loads only its own root document; hash changes are separate view generations.
  if (url.split('#', 1)[0] !== localOrigin + '/' || url.startsWith(localOrigin + '/#/login')) return null
  const { diff, signal: authority } = access
  const controller = new AbortController()
  const session = Object.freeze({ signal: controller.signal })
  const done = deferred<Stop>()
  const starts: (DiffCursor | undefined)[] = [undefined]
  let page = -1
  let pending = false
  let failed = false
  let uncertain = false
  let released = false
  let confirmed = false
  let returning = false
  let sent = false
  let unregister: (() => void) | undefined
  let timer: NodeJS.Timeout | undefined

  function matches() {
    return (
      !signal.aborted &&
      !authority.aborted &&
      access.signal === authority &&
      access.diff === diff &&
      !owner.isDestroyed() &&
      owner.webContents === wc &&
      !wc.isDestroyed() &&
      wc.mainFrame === frame &&
      !frame.isDestroyed() &&
      !frame.detached &&
      frame.parent === null &&
      frame.origin === localOrigin &&
      frame.url === url &&
      !wc.isLoadingMainFrame()
    )
  }
  function current() {
    return checked(
      () => !session.signal.aborted && matches() && access.current() && matches() && !session.signal.aborted,
    )
  }
  if (!current() || occupied.has(wc) || openings.has(signal)) return null
  const { port1: port, port2: remote } = new MessageChannelMain()
  occupied.add(wc)
  openings.add(signal)

  function finish() {
    if (!released || pending) return
    if (confirmed) occupied.delete(wc)
    done.resolve(confirmed && !uncertain ? closed : blocked)
    if (returning && confirmed && checked(() => matches() && access.current() && matches())) {
      returning = false
      try {
        onReturn()
      } catch {
        /* Do not retry a return action. */
      }
    }
  }
  function disconnect(cleared: boolean) {
    if (released) return
    released = true
    confirmed = cleared
    clearTimeout(timer)
    port.off('message', receive)
    port.off('close', lost)
    port.close()
    finish()
  }
  function lost() {
    stop()
    disconnect(false)
  }
  function stop() {
    if (session.signal.aborted) return
    controller.abort()
    starts.length = 0
    clearTimeout(timer)
    signal.removeEventListener('abort', stop)
    authority.removeEventListener('abort', stop)
    wc.off('did-start-navigation', stop)
    wc.off('did-navigate-in-page', stop)
    wc.off('render-process-gone', lost)
    wc.off('destroyed', lost)
    owner.off('closed', lost)
    try {
      unregister?.()
    } catch {
      uncertain = true
    }
    if (!sent) {
      remote.close()
      disconnect(true)
    } else if (!confirmed) {
      // Only a clear acknowledgement proves the remote mount was released.
      timer = setTimeout(() => disconnect(false), 2000)
      try {
        port.postMessage('expire')
      } catch {
        disconnect(false)
      }
    }
  }
  async function handle(op: 'first' | 'next' | 'previous' | 'save') {
    pending = true
    try {
      if (op === 'save') {
        if (page < 0 || failed) return stop()
        const status = uncertain
          ? 'unknown'
          : save
            ? await saveCurrent(access, save, session.signal, current)
            : 'refused'
        if (status === 'unknown') uncertain = true
        if (!current()) return stop()
        port.postMessage(status)
        return
      }
      const index = op === 'first' ? 0 : page + (op === 'next' ? 1 : -1)
      if (failed || (page === -1) !== (op === 'first') || index < 0 || index >= starts.length) return stop()
      const result = await diff.page(session, starts[index])
      if (!current()) return stop()
      starts.length = index + 1
      if (result.next) starts.push(result.next)
      page = index
      port.postMessage(display(result))
    } catch {
      failed = true
      // A failed delivery after a write must never be reported as a failed write.
      if (op === 'save' || !current()) return stop()
      try {
        port.postMessage('failed')
      } catch {
        stop()
      }
    } finally {
      pending = false
      finish()
    }
  }
  function receive({ data, ports }: Electron.MessageEvent) {
    if (ports.length) {
      for (const extra of ports) extra.close()
      return stop()
    }
    if (data === 'back' || data === 'cleared') {
      returning = data === 'back' && current()
      confirmed = true
      stop()
      disconnect(true)
      return
    }
    if (!current() || pending || (data !== 'first' && data !== 'previous' && data !== 'next' && data !== 'save'))
      return stop()
    clearTimeout(timer)
    void handle(data)
  }
  try {
    unregister = access.register(session, 'view', current, done.promise)
    if (!unregister || !current()) {
      stop()
      return null
    }
    signal.addEventListener('abort', stop, { once: true })
    authority.addEventListener('abort', stop, { once: true })
    wc.on('did-start-navigation', stop)
    wc.on('did-navigate-in-page', stop)
    wc.on('render-process-gone', lost)
    wc.on('destroyed', lost)
    owner.on('closed', lost)
    port.on('message', receive)
    port.on('close', lost)
    port.start()
    timer = setTimeout(stop, 5000)
    frame.postMessage('best:document-diff', null, [remote])
    sent = true
  } catch {
    stop()
    return null
  }
  return Object.freeze({
    close() {
      stop()
      return done.promise
    },
    closed: done.promise,
  })
}
