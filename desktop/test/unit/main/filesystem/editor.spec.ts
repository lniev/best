import { randomUUID } from 'node:crypto'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { editorDocumentSchema } from '@best/contracts'
import { readDocument, saveDocument } from '../../../../src/main/filesystem/editor'
import { localToolsAvailable, openProject } from '../../../../src/main/projects/access'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-editor-'))
  roots.push(root)
  const project = await openProject(root)
  const request = { projectId: randomUUID(), path: 'script.js' }
  const file = join(root, request.path)
  const content = '\uFEFF// ' + 'x'.repeat(33000) + '\r\nconst total = 1\r\n'
  writeFileSync(file, content, { mode: 0o700 })
  const original = editorDocumentSchema.parse(await readDocument(project, request))
  const change = { ...request, ...original, content: content.replace('= 1', '= 2') }
  const controller = new AbortController()
  return { root, project, file, original, request, change, controller }
}

const mac = it.runIf(localToolsAvailable)

mac('keeps UTF-8, CRLF and executable mode and invalidates the original editor version', async () => {
  const { project, file, request, original, change, controller } = await setup()
  const approve = vi.fn(async () => true)
  const saved = await saveDocument(project, change, controller.signal, approve)
  expect(approve).toHaveBeenCalledWith(
    '保存文件修改',
    expect.stringContaining('+const total = 2'),
    controller.signal,
  )
  expect(readFileSync(file, 'utf8')).toBe(change.content)
  expect(statSync(file).mode & 0o777).toBe(0o700)
  expect(saved.version).not.toBe(original.version)
  expect(await readDocument(project, request)).toEqual(saved)
  await expect(saveDocument(project, change, controller.signal, approve)).rejects.toThrow('已更改')
  expect(approve).toHaveBeenCalledTimes(1)
})

mac(
  'keeps disk changes made before or during confirmation and forbids cancelled or out-of-scope writes',
  async () => {
    const { project, root, file, original, request, change, controller } = await setup()
    const { signal } = controller
    await expect(saveDocument(project, change, signal, async () => false)).rejects.toThrow('取消')
    await expect(
      saveDocument(project, { ...change, content: '\u0000' }, signal, async () => true),
    ).rejects.toThrow('UTF-8')
    expect(readFileSync(file, 'utf8')).toBe(original.content)
    symlinkSync(file, join(root, 'alias'))
    for (const path of ['alias', '../script.js', 'credentials.json', 'auth.json', '.env']) {
      await expect(readDocument(project, { ...request, path })).rejects.toThrow()
      await expect(saveDocument(project, { ...change, path }, signal, async () => true)).rejects.toThrow()
    }
    await expect(
      saveDocument(project, change, signal, async () => {
        writeFileSync(file, 'new from agent')
        return true
      }),
    ).rejects.toThrow('已更改')
    expect(readFileSync(file, 'utf8')).toBe('new from agent')
    const latest = await readDocument(project, request)
    await expect(
      saveDocument(project, { ...change, version: latest.version }, signal, async () => {
        controller.abort()
        return true
      }),
    ).rejects.toThrow('取消')
    expect(readFileSync(file, 'utf8')).toBe('new from agent')
  },
)
