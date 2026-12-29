import { readFileSync } from 'node:fs'
import { parsePluginManifest, validatePluginPackage, type PluginManifest } from '@best/contracts'
import { describe, expect, it } from 'vitest'
import { inspectLocalReader } from '../../../../src/main/local-plugins/manifest'

const doc = readFileSync(new URL('../../../../../docs/design/plugins/manifest.md', import.meta.url), 'utf8')
const example = [...doc.matchAll(/\x60{3}json\n([\s\S]*?)\n\x60{3}/g)].find(
  (match) => JSON.parse(match[1]).id === 'document-compare',
)![1]
function file(path: string, text: string) {
  return { kind: 'file' as const, path, bytes: new TextEncoder().encode(text) }
}
function bundle(manifest = example, html = '<p>状态</p>') {
  return [file('plugin.json', manifest), file('ui/index.html', html)]
}
function changed(mutate: (m: PluginManifest) => void) {
  const manifest = parsePluginManifest(bundle()[0].bytes)
  mutate(manifest)
  return bundle(JSON.stringify(manifest))
}

describe('local reader declarations', () => {
  it('does not adopt a synchronizable legacy package with unsupported reader declarations', async () => {
    const files = changed((m) => {
      m.views.push({
        id: 'public',
        surface: 'workspace',
        kind: 'page',
        source: { type: 'bundle', path: 'ui/public.html' },
      })
    })
    files.push(file('ui/public.html', '<p>Public</p>'))
    const old = await validatePluginPackage(files)
    expect(old.installable).toBe(true)
    expect(old.unsupported).toContain('service')
    await expect(inspectLocalReader(files)).rejects.toThrow()
  })
  it('accepts the original documentation example without granting online, chat, or result access', async () => {
    const files = bundle()
    const standard = await validatePluginPackage(files)
    expect(standard.installable).toBe(false)
    expect(standard.sdk).toBeUndefined()
    expect(standard.entries).toEqual([])
    expect(standard.unsupported).toContain('service')
    const local = await inspectLocalReader(files)
    expect(local).toEqual({
      pluginId: 'document-compare',
      name: '文档对比',
      packageVersion: '1.0.0',
      sidebar: false,
      progress: true,
      requestsResult: true,
      bundleDigest: standard.digest,
    })
    expect(Object.isFrozen(local)).toBe(true)
    expect(await validatePluginPackage(files)).toEqual(standard)
  })

  it('accepts an explicit local sidebar without turning it into a synchronized pin', async () => {
    const files = changed((m) => {
      m.entrypoints = { sidebar: { view: 'local' } }
    })
    expect((await inspectLocalReader(files)).sidebar).toBe(true)
    expect((await validatePluginPackage(files)).sidebar).toBeNull()
  })

  it('validates and commits to the entire snapshot before callers can replace the bytes', async () => {
    const files = bundle(example, '<link rel="stylesheet" href="status.css"><p>状态</p>')
    files.push(file('ui/status.css', 'p {color:blue}'))
    const expected = await inspectLocalReader(files)
    const pending = inspectLocalReader(files)
    files[2] = file('ui/status.css', 'p {color:green}')
    files[0].bytes.fill(0)
    expect(await pending).toEqual(expected)
    files[0] = file('plugin.json', example)
    expect((await inspectLocalReader(files)).bundleDigest).not.toBe(expected.bundleDigest)
    files.pop()
    await expect(inspectLocalReader(files)).rejects.toMatchObject({ code: 'missing' })
  })

  it('rejects a service as a static file, extra content, malformed pages and duplicate manifest keys', async () => {
    for (const files of [
      [...bundle(), file('services/reader', 'inert')],
      [...bundle(), file('ui/unused.css', 'p {color:blue}')],
      bundle(example, '<iframe></iframe>'),
      bundle(example.replace('{', '{"id":"other",')),
      [file('plugin.json', example)],
    ])
      await expect(inspectLocalReader(files)).rejects.toThrow()
  })

  const invalid: [string, (m: PluginManifest) => void][] = [
    [
      'unavailable host',
      (m) => {
        m.minHostVersion = '2.0.0'
      },
    ],
    [
      'old SDK declaration',
      (m) => {
        delete m.sdkMajor
      },
    ],
    [
      'new SDK',
      (m) => {
        m.sdkMajor = 2
      },
    ],
    [
      'another target',
      (m) => {
        m.services![0].target = 'linux-x64'
      },
    ],
    [
      'another path',
      (m) => {
        m.services![0].entry = 'services/other'
      },
    ],
    [
      'parent traversal',
      (m) => {
        m.services![0].entry = 'services/../reader'
      },
    ],
    [
      'unrelated service',
      (m) => {
        m.services!.push({ id: 'extra', target: 'darwin-arm64', entry: 'services/web', kind: 'web' })
      },
    ],
    [
      'unrelated operation',
      (m) => {
        const service = m.services![0]
        if (service.kind === 'file') service.operations.push({ ...service.operations[0], id: 'another' })
      },
    ],
    [
      'third input',
      (m) => {
        m.fileScopes![0].count = 3
      },
    ],
    [
      'unapproved extension',
      (m) => {
        m.fileScopes![0].extensions = ['.txt', '.html']
      },
    ],
    [
      'unrelated scope',
      (m) => {
        m.fileScopes!.push({ ...m.fileScopes![0], id: 'extra' })
      },
    ],
    [
      'online file request',
      (m) => {
        m.permissions![3].view = 'onlineDetail'
      },
    ],
    [
      'missing cancel permission',
      (m) => {
        m.permissions!.splice(6, 1)
      },
    ],
    [
      'online startup',
      (m) => {
        m.permissions![2].view = 'onlineDetail'
      },
    ],
    [
      'card redirects',
      (m) => {
        const card = m.views[2]
        if (card.kind === 'declarative') card.openView = 'onlineDetail'
        m.permissions![1].target = 'onlineDetail'
      },
    ],
    [
      'online sidebar',
      (m) => {
        m.entrypoints = { sidebar: { view: 'onlineDetail' } }
      },
    ],
    [
      'chat panel',
      (m) => {
        m.entrypoints = { chat: { panels: ['local'] } }
      },
    ],
    [
      'independent page',
      (m) => {
        m.views.push({
          id: 'ordinary',
          kind: 'page',
          surface: 'workspace',
          source: { type: 'bundle', path: 'ui/index.html' },
        })
      },
    ],
    [
      'skill',
      (m) => {
        m.skills = [{ id: 'explain', path: 'skills/explain' }]
      },
    ],
    [
      'tool binding',
      (m) => {
        m.mcp = [{ id: 'calendar', label: '日历', transport: 'remote' }]
      },
    ],
  ]
  it.each(invalid)('rejects %s', async (_name, mutate) => {
    await expect(inspectLocalReader(changed(mutate))).rejects.toThrow()
  })
})
