import { setTimeout as delay } from 'node:timers/promises'
import { BrowserError, type PageProtocol } from './backend'

// Port of click_at_xy, type_text, press_key and scroll from Browser Harness
// 0.1.16 helpers.py. See desktop/third-party/browser-harness-LICENSE.txt.
export type Point = { x: number; y: number }
const codes: Record<string, number> = {
  Enter: 13,
  Tab: 9,
  Space: 32,
  Escape: 27,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
}

export async function press(protocol: PageProtocol, name: string) {
  const shift = name === 'Shift+Tab'
  const code = shift ? 'Tab' : name
  if (!Object.hasOwn(codes, code))
    throw new BrowserError('请使用 Enter、Tab、Shift+Tab、Space、Escape、方向键或编辑键。')
  const props = {
    key: code === 'Space' ? ' ' : code,
    code,
    modifiers: shift ? 8 : 0,
    windowsVirtualKeyCode: codes[code],
  }
  const char = code === 'Enter' ? '\r' : code === 'Space' ? ' ' : undefined
  await protocol.send('Input.dispatchKeyEvent', { type: 'keyDown', ...props, ...(char && { text: char }) })
  await protocol.send('Input.dispatchKeyEvent', { type: 'keyUp', ...props })
}

export async function pointer(protocol: PageProtocol, op: string, point: Point, dest?: Point) {
  const button = op === 'rightClick' ? 'right' : 'left'
  const send = (type: string, options = {}) =>
    protocol.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, ...options })
  if (op === 'hover') {
    await send('mouseMoved')
    return
  }
  for (let clickCount = 1; clickCount <= (op === 'doubleClick' ? 2 : 1); clickCount++) {
    await send('mousePressed', { button, buttons: button === 'left' ? 1 : 2, clickCount })
    try {
      if (dest) {
        // Send moves in order without waiting a full compositor frame per step.
        const moves = await Promise.allSettled(
          Array.from({ length: 10 }, async (_, index) => {
            await delay(16 * index)
            const fraction = (index + 1) / 10
            await send('mouseMoved', {
              button,
              buttons: 1,
              x: point.x + (dest.x - point.x) * fraction,
              y: point.y + (dest.y - point.y) * fraction,
            })
          }),
        )
        const failed = moves.find((move) => move.status === 'rejected')
        if (failed) throw failed.reason
      }
    } finally {
      await send('mouseReleased', { button, buttons: 0, clickCount, ...(dest && { x: dest.x, y: dest.y }) })
    }
  }
}
