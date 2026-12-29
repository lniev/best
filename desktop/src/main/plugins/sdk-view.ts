import type { EventEmitter } from 'node:events'
import { MessageChannelMain } from 'electron'
import { pluginOfferTag, type Link, type PluginRuntimeDocument } from '@best/workspace/plugin-runtime'
import type { PluginTaskPlatform, PluginTaskView } from '@best/workspace/plugin-task-host'

export type SdkView = {
  runtime: PluginRuntimeDocument
  binding: PluginTaskView
  platform: Omit<PluginTaskPlatform, 'onStatus'>
}

export function attachSdkView(
  sdk: SdkView,
  frame: Electron.WebFrameMain,
  current: () => boolean,
  onStatus: PluginTaskPlatform['onStatus'],
) {
  const { port1, port2 } = new MessageChannelMain()
  let listening = false
  let closed = false
  let transferred = false
  let detach: (() => void) | undefined

  function close() {
    if (closed) return
    closed = true
    detach?.()
    port1.close()
    if (!transferred) port2.close()
  }

  const link: Link = {
    send(data) {
      if (closed) return
      if (!current()) return onStatus('blocked')
      port1.postMessage(data)
    },
    listen(receive, lost) {
      if (closed || listening) throw new Error('SDK port unavailable')
      listening = true
      const message = (event: Electron.MessageEvent) => {
        if (event.ports.length) {
          for (const port of event.ports) port.close()
          return lost()
        }
        if (closed || !current()) return lost()
        receive(event.data)
      }
      // Electron types only declare message and close on this EventEmitter.
      const events: EventEmitter = port1
      port1.on('message', message)
      port1.on('close', lost)
      events.on('messageerror', lost)
      detach = () => {
        port1.off('message', message)
        port1.off('close', lost)
        events.off('messageerror', lost)
      }
      port1.start()
      return detach
    },
    close() {
      if (closed) return
      close()
      // A revoked runtime can close its Link without producing a status.
      // Give synchronous failure statuses priority over this fallback.
      queueMicrotask(() => onStatus('blocked'))
    },
  }
  try {
    sdk.binding.attach(sdk.runtime, link, {
      current,
      onStatus,
      context: () => sdk.platform.context(),
      openView: (...args) => sdk.platform.openView(...args),
    })
    // U/T must have accepted this exact document and installed a live listener.
    if (closed || !listening || !current()) link.close()
    else {
      frame.postMessage('best:static-sdk-v1', pluginOfferTag(sdk.runtime.instanceId), [port2])
      transferred = true
    }
    return close
  } catch (error) {
    close()
    throw error
  }
}
