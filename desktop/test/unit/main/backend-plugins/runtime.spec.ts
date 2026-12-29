import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readBackendBundle } from '../../../../src/main/backend-plugins/bundle'
import { runBackend } from '../../../../src/main/backend-plugins/run'

const dirs: string[] = []
const servers: Array<{ close: () => Promise<void> }> = []
const isDarwin = process.platform === 'darwin'

async function makeDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'best-runtime-')))
  dirs.push(dir)
  return dir
}

async function makeBundle(root: string, runtime: 'node' | 'python', permissions: string[], source: string) {
  const entry = runtime === 'node' ? 'index.mjs' : 'index.py'
  const manifest = {
    schemaVersion: 1,
    id: 'probe-plugin',
    name: 'Probe',
    packageVersion: '1.0.0',
    backend: { runtime, entry },
    tools: [
      {
        name: 'probe',
        description: 'probe',
        permissions,
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', maxLength: 64 },
            path: { type: 'string', maxLength: 128 },
            url: { type: 'string', maxLength: 128 },
          },
          required: ['text'],
          additionalProperties: false,
        },
      },
    ],
  }
  const pluginDir = join(root, 'plugin')
  await mkdir(pluginDir, { recursive: true })
  await writeFile(join(pluginDir, 'plugin.json'), JSON.stringify(manifest), 'utf8')
  await writeFile(join(pluginDir, entry), source, 'utf8')
  return readBackendBundle(pluginDir)
}

const nodeSource = `
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function probe(args, ctx) {
  const out = { text: args.text, root: ctx.projectRoot };
  if (args.path) {
    try { out.read = await readFile(ctx.projectRoot ? join(ctx.projectRoot, args.path) : args.path, 'utf8'); } catch (e) { out.readError = e.code; }
    try { await writeFile(ctx.projectRoot ? join(ctx.projectRoot, args.path) : args.path, args.text, 'utf8'); out.wrote = true; } catch (e) { out.writeError = e.code; }
  }
  if (args.url) {
    try { const r = await fetch(args.url); out.net = await r.text(); } catch (e) { out.netError = e.code || e.name; }
  }
  return out;
}
`

const pySource = `
import os
def probe(args, ctx):
    out = {'text': args['text'], 'root': ctx['projectRoot']}
    path = args.get('path')
    if path:
        full = os.path.join(ctx['projectRoot'], path)
        try:
            with open(full, 'r', encoding='utf-8') as f: out['read'] = f.read()
        except OSError as e: out['readError'] = e.errno
        try:
            with open(full, 'w', encoding='utf-8') as f: f.write(args['text'])
            out['wrote'] = True
        except OSError as e: out['writeError'] = e.errno
    return out
`

async function run(
  bundle: Awaited<ReturnType<typeof makeBundle>>,
  args: Record<string, unknown>,
  project: string,
  signal = new AbortController().signal,
) {
  const text = await runBackend(bundle, bundle.manifest.tools[0], args, project, signal)
  return JSON.parse(text) as Record<string, unknown>
}

describe.skipIf(!isDarwin)('backend runtime sandbox', () => {
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()))
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
  })

  it('node: granted read/write cannot escape sandbox via traversal, dotfile, or symlink', async () => {
    const root = await makeDir()
    const project = join(root, 'project')
    await mkdir(project)
    const outside = join(root, 'outside.txt')
    await writeFile(outside, 'outside-secret', 'utf8')
    await writeFile(join(project, '.env'), 'ENV=secret', 'utf8')
    await symlink(outside, join(project, 'link.txt'))
    const bundle = await makeBundle(root, 'node', ['project.read', 'project.write'], nodeSource)
    for (const path of ['../outside.txt', '.env', 'link.txt']) {
      const res = await run(bundle, { text: 'changed', path }, project)
      expect(res.readError).toBeTruthy()
      expect(res.writeError).toBeTruthy()
      expect(res.wrote).toBeUndefined()
    }
    expect(await readFile(outside, 'utf8')).toBe('outside-secret')
    expect(await readFile(join(project, '.env'), 'utf8')).toBe('ENV=secret')
  })

  it('node: no permissions cannot access absolute project paths', async () => {
    const root = await makeDir()
    const project = join(root, 'project')
    await mkdir(project)
    await writeFile(join(project, 'secret.txt'), 'secret', 'utf8')
    const bundle = await makeBundle(root, 'node', [], nodeSource)
    const res = await run(bundle, { text: '你好', path: join(project, 'secret.txt') }, project)
    expect(res.text).toBe('你好')
    expect(res.readError).toBeTruthy()
    expect(res.writeError).toBeTruthy()
    expect(await readFile(join(project, 'secret.txt'), 'utf8')).toBe('secret')
  })

  it('node: project.read cannot write, project.write cannot read', async () => {
    const root = await makeDir()
    const project = join(root, 'project')
    await mkdir(project)
    await writeFile(join(project, 'a.txt'), '原文', 'utf8')
    const readBundle = await makeBundle(root, 'node', ['project.read'], nodeSource)
    const r1 = await run(readBundle, { text: 'x', path: 'a.txt' }, project)
    expect(r1.read).toBe('原文')
    expect(r1.writeError).toBeTruthy()
    const writeBundle = await makeBundle(root, 'node', ['project.write'], nodeSource)
    const r2 = await run(writeBundle, { text: '新内容', path: 'a.txt' }, project)
    expect(r2.readError).toBeTruthy()
    expect(r2.wrote).toBe(true)
    expect(await readFile(join(project, 'a.txt'), 'utf8')).toBe('新内容')
  })

  it('node: network permission allows loopback only when granted', async () => {
    const root = await makeDir()
    const project = join(root, 'project')
    await mkdir(project)
    const server = createServer((_req, res) => res.end('ok'))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    servers.push({ close: () => new Promise((r) => server.close(() => r())) })
    const addr = server.address()
    const url = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/`
    const denied = await makeBundle(root, 'node', [], nodeSource)
    expect((await run(denied, { text: 'a', url }, project)).netError).toBeTruthy()
    const allowed = await makeBundle(root, 'node', ['network'], nodeSource)
    expect((await run(allowed, { text: 'a', url }, project)).net).toBe('ok')
  })

  it('python: utf-8 and permissions', async () => {
    const root = await makeDir()
    const project = join(root, 'project')
    await mkdir(project)
    await writeFile(join(project, 'p.txt'), '旧值', 'utf8')
    const bundle = await makeBundle(root, 'python', ['project.read', 'project.write'], pySource)
    const res = await run(bundle, { text: '中文✓', path: 'p.txt' }, project)
    expect(res.read).toBe('旧值')
    expect(res.wrote).toBe(true)
    expect(await readFile(join(project, 'p.txt'), 'utf8')).toBe('中文✓')
  })

  it('abort stops process without delayed write', async () => {
    const root = await makeDir()
    const project = join(root, 'project')
    await mkdir(project)
    const slow = `
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
export async function probe(args, ctx) {
  await new Promise((r) => setTimeout(r, 500));
  await writeFile(join(ctx.projectRoot, 'late.txt'), 'late', 'utf8');
  return { ok: true };
}
`
    const bundle = await makeBundle(root, 'node', ['project.write'], slow)
    const ac = new AbortController()
    const p = runBackend(bundle, bundle.manifest.tools[0], { text: 'x' }, project, ac.signal)
    setTimeout(() => ac.abort(), 50)
    await expect(p).rejects.toThrow()
    await new Promise((r) => setTimeout(r, 700))
    await expect(readFile(join(project, 'late.txt'), 'utf8')).rejects.toThrow()
  })
})
