/// <reference lib="dom" />
/// <reference types="vite/client" />
import { ipcRenderer } from 'electron'
import { pluginResourcesSchema, pluginParamsSchema } from '@best/contracts'
import { mountPluginAppControls, type AppControls } from '@best/workspace/plugin-app-controls'
import controls from '@best/ui/controls.css?inline'
import feedback from '@best/workspace/feedback.css?inline'
import styles from '@best/workspace/plugin-app-controls/styles.css?inline'
import type { AppCommand, AppConnect, AppReply } from '../shared/plugin-app'
import type { PluginBridge } from '../shared/plugins'
import { appSurface, check, trackLayout, trusted } from './app-layout'
import { gestureGate, protectEditor } from './app-gestures'
import { appPort, exact, type Send } from './app-port'

type Open = NonNullable<PluginBridge['openApp']>
type Status = Parameters<Parameters<Open>[2]>[0]
const targetSchema = pluginResourcesSchema.omit({ files: true })
const css = [controls, feedback, styles].join('\n')

export function createAppViews(bounds: () => number[] | null) {
  if (!trusted()) return
  const protect = protectEditor()
  let active: { key: string; close(): void; focus(): void; endRead(): void } | undefined
  function stop() {
    active?.close()
  }
  const open: Open = (key, input, notify) => {
    if (
      !trusted() ||
      location.hash.startsWith('#/login') ||
      typeof notify !== 'function' ||
      !pluginParamsSchema.shape.installationId.safeParse(key).success ||
      !targetSchema.safeParse(input).success
    ) {
      if (typeof notify === 'function') notify('blocked')
      return
    }
    stop()
    const target = targetSchema.parse(input)
    const { port1: wire, port2: peer } = new MessageChannel()
    const lifetime = new AbortController()
    const { signal } = lifetime
    const reading = new AbortController()
    let connected = false
    let n = 0
    let ui: AppControls | undefined
    let client: ReturnType<typeof appPort> | undefined
    let gate: ReturnType<typeof gestureGate> | undefined
    let surface: ReturnType<typeof appSurface> | undefined
    let frame = 0
    let pulse: number | undefined
    let displayed = false
    let timeout: number | undefined
    const observer = new MutationObserver((records) => {
      if (
        surface &&
        records.some((record) => Array.from(record.removedNodes).some((node) => surface?.includes(node)))
      ) {
        expired()
        return
      }
      checkLayout()
    })
    const send: Send = (body) => {
      check(!signal.aborted && connected)
      try {
        wire.postMessage({ ...body, n: ++n } satisfies AppCommand)
        return n
      } catch {
        end('failed', false)
        throw new Error('Application disconnected')
      }
    }

    function end(status?: Status, remote = true) {
      if (signal.aborted) return
      if (active === view) active = undefined
      surface?.mask(true)
      gate?.reset()
      observer.disconnect()
      cancelAnimationFrame(frame)
      clearInterval(pulse)
      clearTimeout(timeout)
      wire.onmessage = null
      wire.onmessageerror = null
      wire.removeEventListener('close', expired)
      if (connected && remote) {
        try {
          wire.postMessage({ action: 'close', n: ++n } satisfies AppCommand)
        } catch {
          /* detached */
        }
      }
      connected = false
      wire.close()
      if (!remote || !n) peer.close()
      lifetime.abort()
      try {
        releaseRead()
      } finally {
        if (status) notify(status)
      }
    }

    function releaseRead() {
      if (reading.signal.aborted) return
      surface?.mask(true)
      gate?.reset()
      reading.abort()
      try {
        ui?.unmount()
      } finally {
        surface?.clear()
        gate = client = ui = undefined
      }
    }

    // Reading is permanently revoked for this port. Keep the original
    // geometry sequence and viewport alive, never the tools or their keys.
    function endRead(origin: 'renderer' | 'main' | 'controls') {
      if (signal.aborted || reading.signal.aborted) return
      if (!displayed) return expired()
      try {
        clearTimeout(timeout)
        layout.endRead()
        releaseRead()
        if (origin !== 'main') send({ action: 'end-read' })
        if (origin !== 'renderer') notify('read-ended')
        checkLayout()
      } catch {
        expired()
      }
    }
    const expired = () => end('expired')
    const view = {
      key,
      close: () => end(),
      endRead: () => endRead('renderer'),
      focus: () => {
        if (checkLayout() && !layout.obscured()) send({ action: 'focus' })
      },
    }
    active = view
    const layout = trackLayout(
      send,
      () => {
        surface?.mask(true)
        gate?.reset()
      },
      () => {
        check(surface?.shadow && displayed && !reading.signal.aborted)
        clearTimeout(timeout)
        if (!ui) {
          const { shadow, content, slot } = surface
          gate = gestureGate(slot, shadow, authorizedBox, reading.signal, protect)
          client = appPort({
            target,
            signal: reading.signal,
            send,
            expired: () => endRead('controls'),
            current: () => !!authorizedBox(),
            close: () => endRead('controls'),
            take: (...args) => {
              try {
                check(gate)
                return gate.take(...args)
              } catch {
                expired()
                throw new Error('Action refused')
              }
            },
          })
          ui = mountPluginAppControls(content, client.port)
        }
        if (!signal.aborted) surface.mask(false)
      },
    )

    function authorizedBox() {
      if (reading.signal.aborted || signal.aborted || !surface || !displayed || active !== view) return null
      try {
        const now = surface.measure(displayed)
        return now !== 'obscured' && layout.ready(now) ? now.controls : null
      } catch {
        return null
      }
    }
    function checkLayout() {
      if (signal.aborted) return false
      try {
        check(active === view && surface)
        layout.update(surface.measure(displayed, reading.signal.aborted))
        return true
      } catch {
        expired()
        return false
      }
    }
    function tick() {
      if (checkLayout()) frame = requestAnimationFrame(tick)
    }
    function receive(event: MessageEvent<AppReply>) {
      if (signal.aborted) return
      try {
        for (const extra of event.ports) extra.close()
        check(!event.ports.length && event.currentTarget === wire && active === view)
        const m = event.data
        if (m.kind === 'closed') {
          exact(m, 'kind', 'status')
          check(['failed', 'expired', 'blocked', 'return'].includes(m.status))
          return end(m.status, false)
        }
        if (m.kind === 'read-ended') {
          exact(m, 'kind')
          return endRead('main')
        }
        if (!checkLayout()) return
        if (m.kind === 'layout') {
          exact(m, 'kind', 'n')
          layout.ack(m.n)
        } else if (m.kind === 'displayed') {
          exact(m, 'kind')
          check(!displayed)
          displayed = true
          clearTimeout(timeout)
          timeout = window.setTimeout(expired, 3000)
          // D14 releases the hidden slot only after this notification.
          notify('displayed')
          checkLayout()
        } else if (reading.signal.aborted) {
          // Commands already in flight may have produced a last business
          // reply. It cannot reattach the retired controls.
          check(['clear', 'sources', 'expired', 'unavailable', 'done'].includes(m.kind))
        } else {
          check(ui && client)
          client.reply(m, ui)
        }
      } catch {
        expired()
      }
    }

    try {
      surface = appSurface(bounds, css)
      const initial = surface.measure(false)
      check(initial !== 'obscured')
      const { viewport } = initial
      wire.addEventListener('close', expired)
      wire.onmessageerror = expired
      wire.onmessage = receive
      wire.start()
      ipcRenderer.postMessage('best:app-open', { target, viewport } satisfies AppConnect, [peer])
      connected = true
      timeout = window.setTimeout(expired, 50000)
      observer.observe(document, { childList: true, attributes: true, subtree: true })
      document.addEventListener('visibilitychange', expired, { signal })
      for (const event of ['pagehide', 'offline', 'hashchange']) window.addEventListener(event, expired, { signal })
      pulse = window.setInterval(checkLayout, 500)
      tick()
    } catch {
      end('blocked')
    }
  }
  return {
    open,
    stop,
    endRead(key: string) {
      if (active?.key === key) active.endRead()
    },
    close(key: string) {
      if (active?.key !== key) return false
      stop()
      return true
    },
    focus(key: string) {
      if (active?.key !== key) return false
      active.focus()
      return true
    },
  }
}
