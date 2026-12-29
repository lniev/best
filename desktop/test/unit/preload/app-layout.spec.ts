import { afterEach, expect, it, vi } from 'vitest'
import { inside, trackLayout, trusted, type Geometry } from '../../../src/preload/app-layout'

const hidden: Geometry = { viewport: [20, 72, 990, 680], controls: null }
const shown: Geometry = { viewport: [20, 386, 990, 680], controls: [20, 72, 990, 385] }
const moved: Geometry = { viewport: [20, 392, 990, 680], controls: [20, 80, 990, 391] }
function fixture() {
  let n = 0
  const send = vi.fn(() => ++n)
  const mask = vi.fn(),
    reveal = vi.fn()
  const layout = trackLayout(send, mask, reveal)
  return { layout, send, mask, reveal }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
it('pulses with a hidden slot and waits for the matching displayed geometry before revealing', () => {
  let now = 100
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const { layout, send, reveal } = fixture()
  layout.update(hidden)
  layout.ack(1)
  now += 490
  layout.update(hidden)
  expect(send).toHaveBeenCalledTimes(2)
  layout.update(shown)
  layout.ack(2)
  expect(reveal).not.toHaveBeenCalled()
  expect(layout.ready(shown)).toBe(false)
  layout.ack(3)
  expect(layout.ready(shown)).toBe(true)
  expect(reveal).toHaveBeenCalledOnce()
  expect(() => layout.update(hidden)).toThrow()
})
it('never reuses the previous layout after moving back or scrolling a panel', () => {
  const { layout, mask, reveal } = fixture()
  layout.update(shown)
  layout.update(moved)
  layout.update(shown)
  layout.ack(1)
  layout.ack(2)
  expect(layout.ready(shown)).toBe(false)
  expect(reveal).not.toHaveBeenCalled()
  layout.ack(3)
  expect(layout.ready(shown)).toBe(true)
  expect(layout.ready(moved)).toBe(false)
  expect(mask).toHaveBeenCalledTimes(3)
  expect(reveal).toHaveBeenCalledOnce()
})
it('rejects acknowledgements with the wrong sequence, duplicates or a missed deadline', () => {
  let now = 300
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  for (const kind of ['wrong', 'duplicate', 'late', 'lost']) {
    const { layout } = fixture()
    layout.update(shown)
    if (kind === 'duplicate') layout.ack(1)
    if (kind === 'late' || kind === 'lost') now += 1500
    expect(() => (kind === 'lost' ? layout.update(shown) : layout.ack(kind === 'wrong' ? 3 : 1))).toThrow()
  }
})
it('requires the fixed sandboxed main frame without a query or remote path', () => {
  for (const key of ['isMainFrame', 'contextIsolated', 'sandboxed', 'path', 'query', 'origin', 'iframe', 'valid']) {
    const win = { top: null as unknown }
    win.top = key === 'iframe' ? {} : win
    vi.stubGlobal('window', win)
    vi.stubGlobal('process', {
      ...process,
      isMainFrame: key !== 'isMainFrame',
      contextIsolated: key !== 'contextIsolated',
      sandboxed: key !== 'sandboxed',
    })
    vi.stubGlobal('location', {
      origin: key === 'origin' ? 'http://127.0.0.1:4310' : 'https://best.invalid',
      pathname: key === 'path' ? '/api/' : '/',
      search: key === 'query' ? '?x' : '',
    })
    expect(trusted()).toBe(key === 'valid')
  }
})
it('uses a half-open visible rectangle for mouse coordinates', () => {
  expect(inside([2, 3, 5, 6], 2, 3)).toBe(true)
  expect(inside([2, 3, 5, 6], 5, 3)).toBe(false)
  expect(inside([2, 3, 5, 6], 3, 6)).toBe(false)
})

it('never reveals controls on an outstanding ack after read-ended, even with the same viewport', () => {
  const { layout, send, reveal } = fixture()
  layout.update(shown)
  layout.endRead()
  layout.endRead()
  layout.update(hidden)
  layout.ack(1)
  layout.ack(2)
  expect(reveal).not.toHaveBeenCalled()
  expect(send.mock.calls).toEqual([[{ action: 'layout', ...shown }], [{ action: 'layout', ...hidden }]])
  expect(layout.ready(shown)).toBe(false)
  expect(() => layout.update(shown)).toThrow()
})
it('orders cover pulses and one resume through the existing layout sequence without reactivation', () => {
  let now = 100
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const { layout, send, reveal } = fixture()
  layout.update(shown)
  layout.ack(1)
  layout.endRead()
  layout.update('obscured')
  layout.update('obscured')
  now += 500
  layout.update('obscured')
  layout.update(hidden)
  layout.update(hidden)
  expect(layout.obscured()).toBe(true)
  layout.ack(2)
  layout.ack(3)
  expect(layout.obscured()).toBe(true)
  layout.ack(4)
  expect(layout.obscured()).toBe(false)
  now += 500
  layout.update(hidden)
  layout.ack(5)
  expect(send.mock.calls).toEqual([
    [{ action: 'layout', ...shown }],
    [{ action: 'obscure' }],
    [{ action: 'obscure' }],
    [{ action: 'resume', viewport: hidden.viewport }],
    [{ action: 'layout', ...hidden }],
  ])
  expect(reveal).toHaveBeenCalledOnce()
  expect(layout.ready(hidden)).toBe(false)
})
it('does not accept cover before withdrawal or a late acknowledgement for a different cover', () => {
  const { layout } = fixture()
  layout.update(shown)
  expect(() => layout.update('obscured')).toThrow()
  layout.endRead()
  layout.update('obscured')
  expect(() => layout.ack(2)).toThrow()
})
