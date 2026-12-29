import { it, expect, vi } from 'vitest'
import { trackMcpAppData, clearMcpAppData, mcpAppDataCount } from '../../../../src/main/plugins/mcp-app-data'

const tick = () => Promise.resolve().then(() => undefined)
function session(clearData?: () => Promise<void>) {
  return {
    isPersistent: () => false,
    closeAllConnections: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {}),
    clearData: vi.fn(clearData ?? (async () => {})),
  }
}

it('isolates accounts and runs concurrent manual cleanup plus expire', async () => {
  const a = session()
  const b = session()
  const expireA = vi.fn()
  const expireB = vi.fn()
  const destroyA = trackMcpAppData({ userId: 1, expire: expireA }, a)
  const destroyB = trackMcpAppData({ userId: 2, expire: expireB }, b)
  let resolve!: () => void
  a.clearData.mockImplementationOnce(
    () =>
      new Promise<void>((r) => {
        resolve = r
      }),
  )
  const manual = [clearMcpAppData(1), clearMcpAppData(1)]
  await vi.waitFor(() => expect(expireA).toHaveBeenCalledTimes(1))
  expect(a.clearData).not.toHaveBeenCalled()
  expect(mcpAppDataCount(1)).toBe(1)
  let done = false
  void Promise.all(manual).then(() => {
    done = true
  })
  destroyA()
  destroyA()
  await vi.waitFor(() => expect(a.clearData).toHaveBeenCalledTimes(1))
  expect(a.clearCache).toHaveBeenCalledTimes(1)
  expect(a.closeAllConnections).toHaveBeenCalledTimes(1)
  expect(mcpAppDataCount(1)).toBe(1)
  expect(done).toBe(false)
  resolve()
  await Promise.all(manual)
  expect(done).toBe(true)
  expect(mcpAppDataCount(1)).toBe(0)
  expect(mcpAppDataCount(2)).toBe(1)

  destroyB()
  await vi.waitFor(() => expect(mcpAppDataCount(2)).toBe(0))
  expect(expireB).not.toHaveBeenCalled()
})

it('keeps count on a single clearData failure, retries, and expires once synchronously', async () => {
  let destroy!: () => void
  const expire = vi.fn(() => destroy())
  const s = session(vi.fn().mockRejectedValueOnce(new Error('once')).mockResolvedValue(undefined))
  destroy = trackMcpAppData({ userId: 3, expire }, s)
  await expect(clearMcpAppData(3)).rejects.toThrow()
  expect(expire).toHaveBeenCalledTimes(1)
  expect(mcpAppDataCount(3)).toBe(1)
  await clearMcpAppData(3)
  expect(mcpAppDataCount(3)).toBe(0)
  destroy()
  await tick()
  expect(expire).toHaveBeenCalledTimes(1)
  expect(s.clearData).toHaveBeenCalledTimes(2)
})

it('rejects persistent sessions and releases once on natural destroyed', async () => {
  const persistent = session()
  persistent.isPersistent = () => true
  expect(() => trackMcpAppData({ userId: 4, expire: vi.fn() }, persistent)).toThrow()
  const expire = vi.fn()
  const s = session()
  const destroy = trackMcpAppData({ userId: 5, expire }, s)
  destroy()
  await vi.waitFor(() => expect(mcpAppDataCount(5)).toBe(0))
  destroy()
  await tick()
  expect(expire).toHaveBeenCalledTimes(0)
  expect(s.clearData).toHaveBeenCalledTimes(1)
})
