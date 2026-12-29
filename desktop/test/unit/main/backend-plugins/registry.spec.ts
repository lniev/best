import {
  existsSync,
  mkdtempSync,
  realpathSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  readFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BackendRegistry } from '../../../../src/main/backend-plugins/registry'
import type { BackendGrant, BackendManifest, BackendPluginState } from '@best/contracts'

const dirs: string[] = []
const tmp = (): string => {
  const d = mkdtempSync(join(realpathSync(tmpdir()), 'best-backend-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const P1 = '11111111-1111-4111-8111-111111111111'
const P2 = '22222222-2222-4222-8222-222222222222'

const manifest = (version = '1.0.0', extra: Partial<BackendManifest> = {}): BackendManifest => ({
  schemaVersion: 1,
  id: 'demo-plugin',
  name: 'Demo',
  packageVersion: version,
  backend: { runtime: 'node', entry: 'index.mjs' },
  tools: [
    {
      name: 'read',
      description: 'read',
      permissions: ['project.read'],
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', maxLength: 64 } },
        required: ['path'],
        additionalProperties: false,
      },
    },
    {
      name: 'write',
      description: 'write',
      permissions: ['project.read', 'project.write'],
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
  ],
  ...extra,
})

const entry = (): string => `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function read(args, ctx) {
  return readFileSync(join(ctx.projectRoot, args.path), 'utf8');
}
export function write(args, ctx) {
  writeFileSync(join(ctx.projectRoot, args.path), 'written');
  return 'ok';
}
`

const makePlugin = (m: BackendManifest, extraFiles: Record<string, string> = {}): string => {
  const dir = tmp()
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(m))
  writeFileSync(join(dir, 'index.mjs'), entry())
  for (const [name, body] of Object.entries(extraFiles)) writeFileSync(join(dir, name), body)
  return dir
}

type Harness = {
  registry: BackendRegistry
  confirm: { calls: number; accept: boolean }
  choose: { dir?: string }
  saved: unknown[]
}

const harness = (opts: { projectRoot?: string; valid?: () => boolean } = {}): Harness => {
  const projectRoot = opts.projectRoot ?? tmp()
  const projects = [
    { id: P1, name: 'One', authorized: true },
    { id: P2, name: 'Two', authorized: true },
  ]
  const confirm = { calls: 0, accept: true }
  const choose: { dir?: string } = {}
  const saved: unknown[] = []
  const registry = new BackendRegistry({
    userId: 1,
    enabled: true,
    valid: opts.valid ?? (() => true),
    projects: () => projects,
    activeProject: () => P1,
    project: () => projectRoot,
    choose: async () => choose.dir,
    confirm: async () => {
      confirm.calls++
      return confirm.accept
    },
    save: (records) => saved.push(records),
  })
  return { registry, confirm, choose, saved }
}

const preview = async (h: Harness, dir: string): Promise<BackendPluginState> => {
  h.choose.dir = dir
  return h.registry.manage({ op: 'preview' })
}

const install = async (h: Harness, dir: string): Promise<BackendPluginState> => {
  const p = await preview(h, dir)
  return h.registry.manage({ op: 'install', ticket: p.preview!.ticket })
}

const grant = async (
  h: Harness,
  g: BackendGrant,
  expected: BackendGrant | null = null,
): Promise<BackendPluginState> => {
  const rec = h.registry.records().find((r) => r.bundle.manifest.id === 'demo-plugin')!
  return h.registry.manage({ op: 'grant', id: 'demo-plugin', digest: rec.bundle.digest, grant: g, expected })
}

const enable = async (h: Harness, on: boolean): Promise<BackendPluginState> => {
  const rec = h.registry.records().find((r) => r.bundle.manifest.id === 'demo-plugin')!
  return h.registry.manage({ op: 'enable', id: 'demo-plugin', digest: rec.bundle.digest, enabled: on })
}

const bind = (h: Harness, projectId: string, readOnly = false) => {
  const c = new AbortController()
  const fn = h.registry.bind(
    projectId,
    readOnly,
    () => {},
    c.signal,
    async (i) => {
      if (i.op === 'call') throw new Error('Unknown link')
      return JSON.stringify({ tools: [] })
    },
  )
  return { fn: fn!, abort: () => c.abort() }
}

const list = async (fn: (i: { op: 'list' }) => Promise<string>): Promise<{ linkId: string; name: string }[]> =>
  JSON.parse(await fn({ op: 'list' })).tools

describe.skipIf(process.platform !== 'darwin')('BackendRegistry', () => {
  it('cancel clears permission and rejects in-flight call quickly without unhandled rejection', async () => {
    const projectDir = tmp()
    const marker = join(projectDir, 'marker.txt')
    const h = harness({ projectRoot: projectDir })
    const dir = makePlugin(manifest())
    writeFileSync(
      join(dir, 'index.mjs'),
      `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export async function write(args, ctx) {
  writeFileSync(join(ctx.projectRoot, 'marker.txt'), 'started');
  await new Promise((r) => setTimeout(r, 8000));
  return 'done';
}
`,
    )
    await install(h, dir)
    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['write'], permissions: ['project.read', 'project.write'] })
    const b = bind(h, P1)
    const [t] = await list(b.fn)
    const call = b.fn({ op: 'call', linkId: t.linkId, args: { path: 'marker.txt' } })
    const rejected = expect(call).rejects.toThrow(/取消/)
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 2500 })
    const started = Date.now()
    await grant(
      h,
      { projectId: P1, tools: [], permissions: [] },
      { projectId: P1, tools: ['write'], permissions: ['project.read', 'project.write'] },
    )
    await rejected
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('preview does not execute or read extra files into state; install disabled by default', async () => {
    const h = harness()
    const dir = makePlugin(manifest(), { 'secret.txt': 'TOP-SECRET' })
    const p = await preview(h, dir)
    expect(p.preview?.manifest.id).toBe('demo-plugin')
    expect(JSON.stringify(p)).not.toContain('TOP-SECRET')
    expect(h.registry.records()).toHaveLength(0)
    const s = await h.registry.manage({ op: 'install', ticket: p.preview!.ticket })
    expect(s.plugins[0].enabled).toBe(false)
    expect(s.plugins[0].grants).toEqual([])
  })

  it('unauthorized bind falls back; grant per project confirms; missing permission tool not registered', async () => {
    const h = harness()
    await install(h, makePlugin(manifest()))
    await enable(h, true)
    const b0 = bind(h, P1)
    expect(await b0.fn({ op: 'list' })).toBe(JSON.stringify({ tools: [] }))
    await expect(b0.fn({ op: 'call', linkId: 'nope', args: {} })).rejects.toThrow()

    h.confirm.calls = 0
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    expect(h.confirm.calls).toBe(1)
    const b1 = bind(h, P1)
    const tools = await list(b1.fn)
    expect(tools.map((t) => t.name)).toEqual(['read'])
    expect(tools.some((t) => t.name === 'write')).toBe(false)

    const b2 = bind(h, P2)
    expect(await list(b2.fn)).toEqual([])
    const link = tools[0].linkId
    await expect(b2.fn({ op: 'call', linkId: link, args: { path: 'a.txt' } })).rejects.toThrow()
  })

  it('call works after grant; permission shrink or disable invalidates old linkId', async () => {
    const projectDir = tmp()
    writeFileSync(join(projectDir, 'a.txt'), 'hello')
    const h = harness({ projectRoot: projectDir })
    await install(h, makePlugin(manifest()))
    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    const b = bind(h, P1)
    const [t] = await list(b.fn)
    const out = JSON.parse(await b.fn({ op: 'call', linkId: t.linkId, args: { path: 'a.txt' } }))
    expect(out.output).toBe('hello')

    await grant(
      h,
      { projectId: P1, tools: [], permissions: [] },
      { projectId: P1, tools: ['read'], permissions: ['project.read'] },
    )
    await expect(b.fn({ op: 'call', linkId: t.linkId, args: { path: 'a.txt' } })).rejects.toThrow()

    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] }, null)
    const b2 = bind(h, P1)
    const [t2] = await list(b2.fn)
    await enable(h, false)
    await expect(b2.fn({ op: 'call', linkId: t2.linkId, args: { path: 'a.txt' } })).rejects.toThrow()
  })

  it('upgrade same id higher version clears grants; revoke and expiry invalidate', async () => {
    const h = harness()
    await install(h, makePlugin(manifest('1.0.0')))
    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    const b = bind(h, P1)
    const [t] = await list(b.fn)
    await install(h, makePlugin(manifest('1.1.0')))
    expect(h.registry.records()[0].grants).toEqual([])
    await expect(b.fn({ op: 'call', linkId: t.linkId, args: { path: 'a.txt' } })).rejects.toThrow()

    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    const b2 = bind(h, P1)
    const [t2] = await list(b2.fn)
    await grant(
      h,
      { projectId: P1, tools: [], permissions: [] },
      { projectId: P1, tools: ['read'], permissions: ['project.read'] },
    )
    await expect(b2.fn({ op: 'call', linkId: t2.linkId, args: { path: 'a.txt' } })).rejects.toThrow()
  })

  it('disk change after confirm does not alter installed snapshot', async () => {
    const h = harness()
    const dir = makePlugin(manifest())
    await install(h, dir)
    writeFileSync(join(dir, 'index.mjs'), 'throw new Error("changed")')
    const rec = h.registry.records()[0]
    expect(rec.bundle.manifest.id).toBe('demo-plugin')
    expect(readFileSync(join(dir, 'index.mjs'), 'utf8')).toContain('changed')
  })

  it('rejects symlink, oversize, invalid schema and invalid args', async () => {
    const h = harness()
    const dir = makePlugin(
      manifest('1.0.0', { backend: { runtime: 'node', entry: 'index.mjs', files: ['link.mjs'] } }),
    )
    symlinkSync(join(dir, 'index.mjs'), join(dir, 'link.mjs'))
    await expect(preview(h, dir)).rejects.toThrow()

    const big = makePlugin(
      manifest('1.0.0', { backend: { runtime: 'node', entry: 'index.mjs', files: ['big.txt'] } }),
      { 'big.txt': 'x'.repeat(1024 * 1024) },
    )
    await expect(preview(h, big)).rejects.toThrow()

    const bad = tmp()
    writeFileSync(
      join(bad, 'plugin.json'),
      JSON.stringify({
        ...manifest(),
        tools: [
          {
            name: 'bad',
            description: 'x',
            permissions: [],
            inputSchema: { type: 'object', properties: {}, additionalProperties: true },
          },
        ],
      }),
    )
    writeFileSync(join(bad, 'index.mjs'), entry())
    await expect(preview(h, bad)).rejects.toThrow()

    await install(h, makePlugin(manifest()))
    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    const b = bind(h, P1)
    const [t] = await list(b.fn)
    await expect(b.fn({ op: 'call', linkId: t.linkId, args: { path: 123 } })).rejects.toThrow()
  })

  it('confirm cancel does not grant; remove rejects after uninstall', async () => {
    const h = harness()
    await install(h, makePlugin(manifest()))
    await enable(h, true)
    h.confirm.accept = false
    await expect(grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })).rejects.toThrow()
    expect(h.registry.records()[0].grants).toEqual([])

    h.confirm.accept = true
    const rec = h.registry.records()[0]
    await h.registry.manage({ op: 'remove', id: 'demo-plugin', digest: rec.bundle.digest })
    expect(h.registry.records()).toHaveLength(0)
    await expect(enable(h, true)).rejects.toThrow()
  })

  it('two projects bound; disabling P1 keeps P2 list; P1 old and pre-reenable links fail; readOnly hides write', async () => {
    const h = harness()
    await install(h, makePlugin(manifest()))
    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['read', 'write'], permissions: ['project.read', 'project.write'] })
    await grant(h, { projectId: P2, tools: ['read', 'write'], permissions: ['project.read', 'project.write'] })
    const b1 = bind(h, P1)
    const b2 = bind(h, P2)
    const [t1] = await list(b1.fn)
    const p2Tools = await list(b2.fn)
    expect(p2Tools.map((t) => t.name).sort()).toEqual(['read', 'write'])

    const ro = bind(h, P2, true)
    const roTools = await list(ro.fn)
    expect(roTools.map((t) => t.name)).toEqual(['read'])

    await grant(
      h,
      { projectId: P1, tools: [], permissions: [] },
      { projectId: P1, tools: ['read', 'write'], permissions: ['project.read', 'project.write'] },
    )
    expect((await list(b2.fn)).map((t) => t.name).sort()).toEqual(['read', 'write'])
    await expect(b1.fn({ op: 'call', linkId: t1.linkId, args: { path: 'a.txt' } })).rejects.toThrow()

    await enable(h, true)
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    const b1b = bind(h, P1)
    const [t1b] = await list(b1b.fn)
    await expect(b1b.fn({ op: 'call', linkId: t1.linkId, args: { path: 'a.txt' } })).rejects.toThrow()
    expect(t1b.linkId).not.toBe(t1.linkId)
  })

  it('expired ticket is rejected; permission addition confirms once', async () => {
    const h = harness()
    const dir = makePlugin(manifest())
    const p = await preview(h, dir)
    const ticket = p.preview!.ticket
    const realNow = Date.now
    Date.now = () => realNow() + 6 * 60 * 1000
    try {
      await expect(h.registry.manage({ op: 'install', ticket })).rejects.toThrow()
    } finally {
      Date.now = realNow
    }
    expect(h.registry.records()).toHaveLength(0)

    await install(h, makePlugin(manifest()))
    await enable(h, true)
    h.confirm.calls = 0
    await grant(h, { projectId: P1, tools: ['read'], permissions: ['project.read'] })
    expect(h.confirm.calls).toBe(1)
    await grant(
      h,
      { projectId: P1, tools: ['read', 'write'], permissions: ['project.read', 'project.write'] },
      { projectId: P1, tools: ['read'], permissions: ['project.read'] },
    )
    expect(h.confirm.calls).toBe(2)
    await grant(
      h,
      { projectId: P1, tools: ['read'], permissions: ['project.read'] },
      { projectId: P1, tools: ['read', 'write'], permissions: ['project.read', 'project.write'] },
    )
    expect(h.confirm.calls).toBe(2)
  })
})
