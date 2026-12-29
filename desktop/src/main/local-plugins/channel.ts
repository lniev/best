import { MessageChannelMain } from 'electron'
import type { LocalCommand, LocalIssue, LocalReply } from '../../shared/local-plugins'
import { localOrigin } from '../config'
import { trackInput } from './gesture'
import type { Panel, Workspace } from './workspace'

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

export function parseCommand(value: unknown, expected: number): LocalCommand | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype)
    return
  const { action, n, row, rows, task } = value as Record<string, unknown>
  const length = Reflect.ownKeys(value).length
  if (!positive(n) || n !== expected) return
  switch (action) {
    case 'read':
    case 'leave':
    case 'installWeb':
    case 'install':
      if (length === 2) return { action, n }
      break
    case 'openWeb':
    case 'stopWeb':
    case 'compare':
    case 'remove':
    case 'revoke':
    case 'enable':
    case 'disable':
      if (length === 3 && positive(row)) return { action, n, row }
      break
    case 'view':
    case 'cancel':
    case 'clear':
      if (length === 3 && positive(task)) return { action, n, task }
      break
    case 'pins':
      if (
        length === 3 &&
        Array.isArray(rows) &&
        rows.length <= 1024 &&
        Object.keys(rows).length === rows.length &&
        [...rows].every(positive) &&
        new Set(rows).size === rows.length
      )
        return { action, n, rows }
  }
}

export function attachLocalWindow(
  owner: Electron.BrowserWindow,
  resolve: () => Promise<Workspace | LocalIssue>,
  logout: () => void,
) {
  const wc = owner.webContents
  let disconnect: (() => Promise<void>) | undefined
  let closing: Promise<void> | undefined
  let destroyed = false
  const trusted = (frame: Electron.WebFrameMain, url: string) =>
    !destroyed &&
    !owner.isDestroyed() &&
    !wc.isDestroyed() &&
    !wc.isLoadingMainFrame() &&
    frame === wc.mainFrame &&
    !frame.isDestroyed() &&
    !frame.detached &&
    frame.parent === null &&
    frame.origin === localOrigin &&
    frame.url === url &&
    url.split('#', 1)[0] === localOrigin + '/' &&
    !url.startsWith(localOrigin + '/#/login')
  function close() {
    return disconnect?.() ?? closing
  }
  function connect(event: Electron.IpcMainEvent, ...args: unknown[]) {
    const frame = event.senderFrame
    if (
      !frame ||
      event.sender !== wc ||
      args.length ||
      event.ports?.length ||
      disconnect ||
      closing ||
      !trusted(frame, frame.url)
    )
      return
    const url = frame.url
    const { port1: port, port2: remote } = new MessageChannelMain()
    const lifetime = new AbortController()
    const { signal } = lifetime
    const action = Object.freeze({ owner, frame, signal })
    const capture = trackInput(action)
    let panel: Panel | undefined
    let sequence = 0
    const live = () => !signal.aborted && trusted(frame, url)
    function end() {
      if (disconnect !== end) return closing ?? Promise.resolve()
      disconnect = undefined
      lifetime.abort()
      port.close()
      closing = (panel?.close() ?? Promise.resolve()).finally(() => {
        closing = undefined
      })
      return closing
    }
    disconnect = end
    function send(reply: LocalReply) {
      try {
        if (live()) port.postMessage(reply)
        else void end()
      } catch {
        void end()
      }
    }
    async function receive({ data, ports }: Electron.MessageEvent) {
      for (const extra of ports) extra.close()
      const command = parseCommand(data, ++sequence)
      if (!command || ports.length || !live() || command.action === 'leave') return void end()
      try {
        const dispatch = capture(command)
        const session = await resolve()
        if (!live()) return void end()
        if (typeof session === 'string') return send({ n: command.n, issue: session })
        panel ??= session.panel(action, (focus) => send({ focus }))
        const currentPanel = panel
        send(await dispatch(() => currentPanel.handle(command)))
      } catch {
        send({ n: command.n, issue: 'blocked' })
      }
    }
    port.on('message', receive)
    port.once('close', end)
    port.start()
    try {
      frame.postMessage('best:local-port', null, [remote])
    } catch {
      remote.close()
      void end()
    }
  }
  wc.ipc.on('best:local-connect', connect)
  wc.on('did-start-navigation', (event) => {
    if (!event.isMainFrame) return
    void close()
    if (event.url.startsWith(localOrigin + '/#/login')) logout()
  })
  wc.on('did-navigate-in-page', (_event, _url, main) => {
    if (main) void close()
  })
  wc.on('render-process-gone', () => void close())
  let waiting = false
  owner.on('close', (event) => {
    const proof = close()
    if (!proof) return
    event.preventDefault()
    if (waiting) return
    waiting = true
    void proof.then(() => {
      if (!owner.isDestroyed()) owner.close()
    })
  })
  owner.once('closed', () => {
    destroyed = true
    void close()
  })
  return close
}
