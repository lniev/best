import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { chatLinkResultSchema } from '@best/contracts'
import { resolveChatLink } from '../../../../src/main/filesystem/chat-link'
import { access, localToolsAvailable, openProject, releaseProject } from '../../../../src/main/projects/access'

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
afterEach(() => {
  for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-quick-link-'))
  roots.push(root)
  const path = (name: string) => join(root, 'project', name)
  mkdirSync(path('src'), { recursive: true })
  const project = await openProject(path(''))
  const grant = access(project)
  const controller = new AbortController()
  const confirm = vi.fn(async (_title: string, _detail: string, _signal: AbortSignal) => true)
  const launch = vi.fn(async (_path: string) => '')
  const preview = vi.fn()
  const read = async (href: string, op: 'inspect' | 'open' = 'inspect') => chatLinkResultSchema.parse(
    await resolveChatLink(grant, { op, projectId: 'fixture', href }, controller.signal, { confirm, launch, preview }),
  )
  return { root, project, controller, path, confirm, launch, preview, read }
}

mac('resolves only project-relative targets and Orca line suffixes without opening links in the background', async () => {
  const { path, read, preview, confirm } = await fixture()
  writeFileSync(path('src/单 价.ts'), 'x')
  writeFileSync(path('notes.md'), '中文')
  writeFileSync(path('notes.pdf'), '%PDF-1.7')
  const absolute = path('src/单 价.ts')
  for (const href of [
    './src/单%20价.ts:3:5', absolute + '#L3C5-L9', pathToFileURL(absolute).href + ':1#L3C5',
    'file://localhost' + absolute + '#L3C5', 'sandbox:' + absolute + '#L3C5',
  ]) expect(await read(href)).toEqual({ kind: 'code', path: 'src/单 价.ts', line: 3, column: 5, bytes: 1 })
  expect(await read('src/')).toEqual({ kind: 'folder', path: 'src' })
  expect(await read('notes.md', 'open')).toEqual({ kind: 'document', path: 'notes.md', bytes: 6, inline: true })
  expect(await read('notes.pdf')).toMatchObject({ kind: 'document', path: 'notes.pdf', bytes: 8 })
  expect(preview).not.toHaveBeenCalled()
  await read('notes.pdf', 'open')
  expect(preview).toHaveBeenCalledExactlyOnceWith(path('notes.pdf'))
  expect(confirm).not.toHaveBeenCalled()
})

mac('blocks out-of-project files, private paths, symlinks, hard links, unsafe protocols and revoked grants', async () => {
  const { path, project, read, root, launch, preview } = await fixture()
  const outside = join(root, 'outside')
  writeFileSync(outside, 'private')
  linkSync(outside, path('hard.pdf'))
  symlinkSync(outside, path('link.pdf'))
  symlinkSync(root, path('jump'))
  for (const name of ['notes.md', '.env', 'tokens.json']) writeFileSync(path(name), 'x')
  for (const href of [
    '../outside', path('notes.md') + '/../notes.md', 'src/%2E%2E/notes.md', outside, 'file://site/notes.md',
    '//site/notes.md', '.env', 'tokens.json', 'hard.pdf', 'link.pdf', 'jump/outside', 'data:image/png,hi',
    'https://example.org', 'javascript:alert(1)', 'notes.md%00', 'src%2Fnotes.md',
  ]) await expect(read(href, 'open')).rejects.toThrow()
  releaseProject(project)
  await expect(read('notes.md', 'open')).rejects.toThrow()
  expect(launch).not.toHaveBeenCalled()
  expect(preview).not.toHaveBeenCalled()
})

mac('returns only validated raster content and rejects extension spoofing', async () => {
  const { path, read } = await fixture()
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
  writeFileSync(path('tiny.png'), Buffer.from(png, 'base64'))
  writeFileSync(path('renamed.jpg'), Buffer.from(png, 'base64'))
  expect(await read('tiny.png', 'open')).toMatchObject({ kind: 'image', image: 'data:image/png;base64,' + png })
  await expect(read('renamed.jpg', 'open')).rejects.toThrow()
})

mac('requires a fresh approval for executable commands and rechecks identity after confirmation', async () => {
  const { path, read, confirm, launch, controller } = await fixture()
  const command = 'Start $(echo).command'
  writeFileSync(path(command), 'no shell')
  await expect(read(command, 'open')).rejects.toThrow()
  chmodSync(path(command), 0o700)
  expect(await read(command)).toEqual({ kind: 'app', path: command })
  expect(confirm).not.toHaveBeenCalled()
  confirm.mockResolvedValueOnce(false)
  await expect(read(command, 'open')).rejects.toThrow('取消')
  confirm.mockImplementationOnce(async () => {
    renameSync(path(command), path('old'))
    writeFileSync(path(command), 'other', { mode: 0o700 })
    return true
  })
  await expect(read(command, 'open')).rejects.toThrow('更改')
  expect(launch).not.toHaveBeenCalled()
  await read(command, 'open')
  expect(confirm).toHaveBeenLastCalledWith('执行本机脚本', expect.stringContaining(path(command)), controller.signal)
  expect(launch).toHaveBeenCalledExactlyOnceWith(path(command))
  confirm.mockImplementationOnce(async () => {
    controller.abort()
    return true
  })
  await expect(read(command, 'open')).rejects.toThrow()
  expect(launch).toHaveBeenCalledTimes(1)
})

mac('accepts ordinary application bundles but refuses a changed executable', async () => {
  const { path, read, launch, confirm } = await fixture()
  const bundle = 'Best.app'
  mkdirSync(path('Best.app/Contents/MacOS'), { recursive: true })
  writeFileSync(path('Best.app/Contents/Info.plist'), '<plist/>')
  const binary = path('Best.app/Contents/MacOS/Best')
  writeFileSync(binary, 'fixture', { mode: 0o700 })
  await expect(read('Best.app/Contents/Info.plist')).rejects.toThrow()
  await read(bundle)
  expect(launch).not.toHaveBeenCalled()
  confirm.mockImplementationOnce(async () => {
    writeFileSync(binary, 'replaced')
    return true
  })
  await expect(read(bundle, 'open')).rejects.toThrow('更改')
  expect(launch).not.toHaveBeenCalled()
  await read(bundle, 'open')
  expect(launch).toHaveBeenCalledExactlyOnceWith(path(bundle))
})
