import { expect, it, vi } from 'vitest'
import { allowTabRequest, serveTabAsset, tabWindowOrigin, tabWindowUrl } from '../../../../src/main/browser/tab-window-assets'

const app = 'https://best.invalid'
const dev = 'http://127.0.0.1:5173'
function allowed(origin: string, url: string, resourceType: Electron.OnBeforeRequestListenerDetails['resourceType']) {
  return allowTabRequest(origin, { method: 'GET', url, resourceType })
}

it('allows only the dedicated toolbar document and its local assets, never app pages, frames or APIs', async () => {
  expect(tabWindowOrigin(app + '/#/chat', false)).toBe(app)
  expect(allowed(app, tabWindowUrl(app), 'mainFrame')).toBe(true)
  const file = vi.fn(async (_url: string) => new Response('local', { headers: { 'Content-Type': 'text/html' } }))
  const response = await serveTabAsset(app, new Request(tabWindowUrl(app)), file)
  expect(file.mock.calls[0][0]).toMatch(/\/renderer\/tab-window\.html$/)
  expect(response.headers.get('content-security-policy')).toContain("connect-src 'none'")
  expect(response.headers.get('content-security-policy')).toContain("frame-src 'none'")
  expect(response.headers.get('referrer-policy')).toBe('no-referrer')
  expect(await response.text()).toBe('local')
  const asset = app + '/assets/tab-window-a_1.js'
  expect(allowed(app, asset, 'script')).toBe(true)
  expect(allowed(app, asset, 'mainFrame')).toBe(false)
  expect(allowed(app, asset, 'subFrame')).toBe(false)
  expect(allowed(app, asset, 'xhr')).toBe(false)
  expect((await serveTabAsset(app, new Request(asset), file)).ok).toBe(true)
  for (const raw of ['/', '/chat', '/index.html', '/api/auth/refresh', '/assets/foo%2fsecret.js',
    '/assets/../index.html', '/src/main.ts', '/tab-window.html?redirect']) {
    const url = app + raw
    expect(allowed(app, url, 'mainFrame')).toBe(false)
    expect(allowed(app, url, 'script')).toBe(false)
    expect((await serveTabAsset(app, new Request(url), file)).status).toBe(403)
  }
  expect(file).toHaveBeenCalledTimes(2)
})

it('only admits Vite modules and HMR on the owner loopback origin in development', () => {
  expect(tabWindowOrigin(dev + '/#/chat', true)).toBe(dev)
  expect(() => tabWindowOrigin(dev, false)).toThrow()
  for (const url of ['http://localhost:5173/', 'https://example.test', 'https://user@best.invalid',
    'blob:https://best.invalid/foo', 'file:///tmp/test']) expect(() => tabWindowOrigin(url, true)).toThrow()
  for (const path of ['/@vite/client', '/@react-refresh', '/src/tab-window.tsx?t=1', '/@fs/workspace/shared.ts',
    '/node_modules/.vite/deps/react.js?v=42']) expect(allowed(dev, dev + path, 'script')).toBe(true)
  expect(allowed(dev, 'ws://127.0.0.1:5173/?token=abc', 'webSocket')).toBe(true)
  for (const url of ['ws://127.0.0.1:5173/api/socket', 'ws://127.0.0.1:9912/', 'wss://example.test/'])
    expect(allowed(dev, url, 'webSocket')).toBe(false)
  for (const url of ['https://example.test/src/boot.js', 'http://127.0.0.1:4310/src/boot.js',
    dev + '/api/agent', dev + '/@fs/folder/.env', dev + '/src/%2fetc.js', app + '/assets/boot.js'])
    expect(allowed(dev, url, 'script')).toBe(false)
})
