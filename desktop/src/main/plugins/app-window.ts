import { randomUUID } from 'node:crypto'
import { session } from 'electron'
import { createPluginRuntime, PLUGIN_RUNTIME_TIMEOUT_MS } from '@best/workspace/plugin-runtime'
import type { AppHostOptions } from '@best/workspace/plugin-app-host'
import type { AppCommand, AppConnect, AppProof, AppReply } from '../../shared/plugin-app'
import { localOrigin, type DesktopConfig } from '../config'
import { check } from '../device/channel'
import { appControls, exact } from './app-controls'
import type { PluginAuthority } from './authority'
import { createPage, type PluginPage } from './view'

type Status = Extract<AppReply, { kind: 'closed' }>['status']
type Measure = (box: unknown) => Electron.Rectangle | null
type Activation = { at: number; via: 'Enter' | ' ' } | { at: number; via: 'mouse'; x: number; y: number }

function inside(inner: Electron.Rectangle, outer: Electron.Rectangle) {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  )
}

function sameBounds(a: Electron.Rectangle, b: Electron.Rectangle) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

export function attachAppWindow(
  owner: Electron.BrowserWindow,
  config: DesktopConfig,
  authority: PluginAuthority,
  foreground: () => boolean,
  measure: Measure,
  replace: () => void,
) {
  const wc = owner.webContents
  let active: AbortController | undefined
  function expire() {
    active?.abort()
  }

  wc.ipc.on('best:app-open', (event, request: AppConnect, ...extra) => {
    const { ports = [] } = event
    const controller = new AbortController()
    try {
      check(
        ports.length === 1 &&
          !extra.length &&
          config.origin === localOrigin &&
          !config.development &&
          event.sender === wc &&
          foreground() &&
          event.senderFrame === wc.mainFrame &&
          wc.session === session.fromPartition(config.partition, { cache: false }) &&
          authority.signedIn,
      )
      exact(request, 'target', 'viewport')
      const rect = measure(request.viewport)
      check(rect)
      expire()
      replace()
      active = controller
      controller.signal.addEventListener(
        'abort',
        () => {
          if (active === controller) active = undefined
        },
        { once: true },
      )
      const backend = session.fromPartition(config.partition + '-api', { cache: false })
      const access = authority.appAccess(request.target, backend, controller.signal)
      check(access && !access.signal.aborted && !controller.signal.aborted)
      bind(ports[0], controller, access, wc.mainFrame, rect)
    } catch {
      controller.abort()
      for (const port of ports) port.close()
    }
  })

  function bind(
    port: Electron.MessagePortMain,
    controller: AbortController,
    access: NonNullable<ReturnType<PluginAuthority['appAccess']>>,
    frame: Electron.WebFrameMain,
    initial: Electron.Rectangle,
  ) {
    let page: PluginPage | undefined
    let controls: ReturnType<typeof appControls> | undefined
    let rect = initial
    let strip: Electron.Rectangle | undefined
    let activation: Activation | undefined
    let serial = 0
    let closed = false
    let opened = false
    let obscured = false
    const zoom = wc.getZoomFactor()
    let deadline = performance.now() + 1500
    let pulse = setTimeout(expired, 1500)
    let reveal: NodeJS.Timeout | undefined
    function expired() {
      close('expired')
    }
    function close(status: Status = 'failed') {
      if (closed) return
      closed = true
      reset()
      clearTimeout(pulse)
      clearTimeout(reveal)
      wc.off('before-input-event', key)
      wc.off('before-mouse-event', mouse)
      wc.off('blur', reset)
      port.off('message', receive)
      access.signal.removeEventListener('abort', expired)
      try {
        port.postMessage({ kind: 'closed', status } satisfies AppReply)
      } catch {
        // A detached peer must not prevent local revocation.
      }
      port.close()
      controller.abort()
      controls?.close()
      page?.close()
      page = controls = undefined
    }
    function current(target = access.target) {
      return (
        !closed &&
        active === controller &&
        !access.signal.aborted &&
        performance.now() < deadline &&
        foreground() &&
        owner.webContents === wc &&
        frame === wc.mainFrame &&
        wc.getZoomFactor() === zoom &&
        authority.signedIn &&
        access.current(target)
      )
    }
    function retained() {
      try {
        return current() && (obscured ? page?.obscured(rect) : page?.displayed(rect)) === true
      } catch {
        return false
      }
    }
    function displayed() {
      return !obscured && retained()
    }
    // App12 owns the control stream, not the static view or E14 page lease.
    // Drop the entire read capability before abort can re-enter callbacks.
    function endRead() {
      if (closed || !controls) return
      if (!opened || !displayed()) return expired()
      const previous = controls
      controls = strip = undefined
      clearTimeout(reveal)
      reset()
      previous.close()
      send({ kind: 'read-ended' })
    }
    function send(reply: AppReply) {
      if (closed) return
      try {
        if (reply.kind !== 'clear') check(opened ? retained() : current())
        port.postMessage(reply)
      } catch {
        expired()
      }
    }

    function reset() {
      activation = undefined
    }
    function mouse(_: Electron.Event, input: Electron.MouseInputEvent) {
      if (input.type === 'mouseMove') return
      reset()
      if (
        input.type === 'mouseUp' &&
        input.button === 'left' &&
        strip &&
        wc.isFocused() &&
        (input.clickCount ?? 1) === 1 &&
        displayed()
      ) {
        activation = { at: performance.now(), via: 'mouse', x: input.x, y: input.y }
      }
    }
    function key(_: Electron.Event, input: Electron.Input) {
      if (input.type === 'keyUp' && input.key === 'Enter') return
      reset()
      if (
        strip &&
        !input.isAutoRepeat &&
        !input.isComposing &&
        wc.isFocused() &&
        displayed() &&
        ((input.type === 'keyDown' && input.key === 'Enter') || (input.type === 'keyUp' && input.key === ' '))
      ) {
        activation = { at: performance.now(), via: input.key }
      }
    }
    function claim(proof: AppProof) {
      const record = activation
      reset()
      exact(proof, 'button', 'via')
      const button = measure(proof.button)
      check(
        record &&
          strip &&
          button &&
          inside(button, strip) &&
          displayed() &&
          wc.isFocused() &&
          performance.now() - record.at <= 1000 &&
          record.via === proof.via,
      )
      if (record.via === 'mouse') {
        check(inside({ x: record.x, y: record.y, width: 1, height: 1 }, button))
      }
    }

    const display: AppHostOptions['display'] = async (resources, signal) => {
      const doc = await createPluginRuntime({ target: access.target, resources, signal })
      check(!doc.sdk && !page && !signal.aborted && current())
      return new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => close('failed'), PLUGIN_RUNTIME_TIMEOUT_MS)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            resolve(false)
          },
          { once: true },
        )
        page = createPage(
          owner,
          'https://' + randomUUID() + '.invalid/',
          {
            status: 'ok',
            bytes: new TextEncoder().encode(doc.html),
            policy: doc.desktopPolicy,
          },
          (status) => {
            clearTimeout(timer)
            if (status !== 'displayed' || !current()) return close(status === 'return' ? 'return' : 'failed')
            // createPage reports readiness before it applies native bounds.
            queueMicrotask(() => resolve(displayed()))
          },
          doc.instanceId,
          {
            userId: access.target.userId,
            expire: expired,
          },
        )
        page.bounds(rect)
      })
    }

    function acknowledge(n: number) {
      deadline = performance.now() + 1500
      clearTimeout(pulse)
      pulse = setTimeout(expired, 1500)
      send({ kind: 'layout', n })
    }

    async function handle(message: AppCommand) {
      check((opened ? retained() : current()) && Number.isSafeInteger(message.n) && message.n === ++serial)
      const { n, action } = message
      if (action === 'close' || action === 'focus') {
        exact(message, 'action', 'n')
        if (action === 'close') return close('return')
        if (opened && !obscured) page?.focus()
        return
      }
      if (action === 'end-read' || action === 'obscure') {
        exact(message, 'action', 'n')
        check(opened && page)
        endRead()
        if (closed || action === 'end-read') return
        if (!obscured) {
          page.bounds(null)
          obscured = true
        }
        check(retained())
        return acknowledge(n)
      }
      if (action === 'resume') {
        exact(message, 'action', 'n', 'viewport')
        check(opened && obscured && !controls && page)
        const next = measure(message.viewport)
        check(next)
        rect = next
        page.bounds(rect)
        obscured = false
        check(displayed())
        page.focus()
        return acknowledge(n)
      }
      if (action !== 'layout') {
        // A command already queued when the lifetime ended cannot become
        // a new gesture, renew layout or force the retained page to reload.
        if (opened && !controls && ['cancel', 'sources', 'input', 'prepare', 'allow', 'deny'].includes(action)) return
        check(opened && !obscured && strip && controls)
        const read = controls
        try {
          await read.command(message)
        } catch (error) {
          if (read === controls) throw error
        }
        return
      }
      check(!obscured)
      exact(message, 'action', 'n', 'viewport', 'controls')
      const viewport = measure(message.viewport)
      const next = measure(message.controls)
      check(viewport)
      if (message.controls === null) check(!strip)
      else {
        check(opened && next && next.y + next.height <= viewport.y)
        // A control layout may already be in flight at local expiry. Ack
        // its serial only. It cannot move the view or renew the deadline.
        if (!controls) return send({ kind: 'layout', n })
        clearTimeout(reveal)
      }
      if (!strip || !next || !sameBounds(strip, next) || !sameBounds(rect, viewport)) reset()
      strip = next ?? undefined
      rect = viewport
      page?.bounds(rect)
      acknowledge(n)
    }
    function receive(event: Electron.MessageEvent) {
      if (event.ports.length) {
        for (const extra of event.ports) extra.close()
        return expired()
      }
      void handle(event.data).catch(expired)
    }
    controller.signal.addEventListener('abort', expired, { once: true })
    access.signal.addEventListener('abort', expired, { once: true })
    port.once('close', expired)
    port.on('message', receive)
    wc.on('before-input-event', key)
    wc.on('before-mouse-event', mouse)
    wc.on('blur', reset)
    controls = appControls(access, { current, displayed, display, claim, reset, send, endRead, close: expired })
    check(current())
    port.start()
    void controls
      .open()
      .then(() => {
        if (closed) return
        opened = true
        reveal = setTimeout(expired, 3000)
      })
      .catch(expired)
  }
  return expire
}
