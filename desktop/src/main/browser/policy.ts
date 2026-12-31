import type { Rectangle } from 'electron'

// The desktop renderer can run on loopback in development. Other local ports
// are valid preview targets, but its own origin must never be a guest page.
export function browserUrl(raw: string, appOrigin: string, socket = false) {
  if (raw.length > 8192 || /[\p{Cc}\\]/u.test(raw)) return
  const url = URL.parse(raw)
  if (!url || url.username || url.password || url.href.length > 8192) return
  if (url.protocol !== 'http:' && url.protocol !== 'https:' &&
    !(socket && (url.protocol === 'ws:' || url.protocol === 'wss:'))) return
  const host = url.hostname.replace(/\.+$/, '')
  if (!host || host === 'best.invalid' || host.endsWith('.best.invalid')) return
  const app = new URL(appOrigin)
  if (host === app.hostname && url.port === app.port) return
  return url.href
}

// DOM bounds are CSS pixels. Electron child views use device-independent pixels,
// so zoom applies once and display scale is already handled by the window.
export function browserBounds(rect: Rectangle, [width, height]: number[], zoom: number, detached = false): Rectangle | undefined {
  // Protect the rail and toolbar. Standalone windows have only the 42px
  // tab strip and 39px navigation row above the page.
  const left = Math.ceil(Math.max(detached ? 0 : 52, rect.x) * zoom)
  const top = Math.ceil(Math.max(detached ? 81 : 87, rect.y) * zoom)
  const right = Math.floor(Math.min(width, (rect.x + rect.width) * zoom))
  const bottom = Math.floor(Math.min(height, (rect.y + rect.height) * zoom))
  if (!(right > left && bottom > top)) return
  return { x: left, y: top, width: right - left, height: bottom - top }
}
