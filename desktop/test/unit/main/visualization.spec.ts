import { expect, it, vi } from 'vitest'
import { desktopConfig } from '../../../src/main/config'
import { allowRequest, contentPolicy } from '../../../src/main/renderer'
import { servePreview } from '../../../src/main/visualization'
import { visualizationOrigin } from '../../../src/shared/visualizations'

const config = desktopConfig(true, {})
const id = '00000000-0000-4000-8000-000000000031'
const href = visualizationOrigin + '/' + id + '/1'

it('only serves the task selector as a sandboxed preview subframe without relaxing host scripts', async () => {
  expect(allowRequest(config, new URL(href), 'subFrame')).toBe(true)
  for (const type of ['mainFrame', 'script', 'xhr'] as const)
    expect(allowRequest(config, new URL(href), type)).toBe(false)
  for (const invalid of [href + '?path=a.html', href + '/../a', href + '/more', href.replace(id, '123')])
    expect(allowRequest(config, new URL(invalid), 'subFrame')).toBe(false)
  const load = vi.fn(async () => '<button>切换</button>')
  const response = await servePreview(new Request(href), config.origin, load)
  expect(load).toHaveBeenCalledWith(id, 1)
  const csp = response.headers.get('content-security-policy')
  expect(csp).toContain("sandbox allow-scripts; default-src 'none'")
  expect(csp).not.toContain('allow-same-origin')
  expect(contentPolicy(config)).toContain("script-src 'self';")
  expect(await response.text()).toContain('<button>切换</button>')
})

it('rejects writes and keeps exception details out of missing previews', async () => {
  const load = vi.fn(async () => { throw new Error('/private/path') })
  expect((await servePreview(new Request(href, { method: 'POST' }), config.origin, load)).type).toBe('error')
  expect(load).not.toHaveBeenCalled()
  const html = await (await servePreview(new Request(href), config.origin, load)).text()
  expect(html).toContain('预览不可用')
  expect(html).not.toContain('/private/path')
})
