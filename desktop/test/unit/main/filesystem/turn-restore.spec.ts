import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import * as changes from '../../../../src/main/filesystem/changes'
import { read, snapshot, target } from '../../../../src/main/filesystem/files'
import { restoreFiles, revisionPatch, type FileRevision } from '../../../../src/main/filesystem/turn-restore'
import { access, localToolsAvailable, openProject, type ToolContext } from '../../../../src/main/projects/access'

const mac = it.runIf(localToolsAvailable)
const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function setup() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-turn-restore-'))
  roots.push(root)
  const project = access(await openProject(root))
  const approve = vi.fn<ToolContext['approve']>(async () => true)
  const changed = vi.fn<ToolContext['changed']>()
  const context = { approve, changed, output: vi.fn(), signal: new AbortController().signal }
  const file = (name: string) => join(root, name)
  function revision(path: string, original: string | null, edited: string | null): FileRevision {
    const { parent } = target(project, path)
    if (original !== null) writeFileSync(file(path), original, { mode: 0o751 })
    const before = snapshot(project, path, 'preview')
    if (edited === null) unlinkSync(file(path))
    else {
      writeFileSync(file(path), edited)
      chmodSync(file(path), 0o600)
    }
    return { path, parent, before, after: snapshot(project, path, 'preview') }
  }
  const restore = (...files: FileRevision[]) => restoreFiles(project, files, context)
  return { project, file, approve, context, revision, restore }
}

mac('restores edits, deletions and empty creations in one approval, preserving original bytes and mode', async () => {
  const { project, file, approve, context, revision, restore } = await setup()
  const original = '\uFEFForiginal\r\n'
  writeFileSync(file('edited'), original, { mode: 0o700 })
  read(project, 'edited', context)
  await changes.write(project, 'edited', 'modified', context)
  const edit = context.changed.mock.calls[0][0].revision!
  const created = revision('new', null, '')
  const deleted = revision('removed', 'previous', null)
  expect(revisionPatch(created)).toContain('--- /dev/null\n+++ b/new')
  approve.mockClear().mockResolvedValueOnce(false)
  await expect(restore(edit, created, deleted)).rejects.toThrow('未批准')
  expect(readFileSync(file('edited'), 'utf8')).toBe('modified')
  expect(existsSync(file('new'))).toBe(true)
  expect(existsSync(file('removed'))).toBe(false)
  approve.mockClear()
  await restore(edit, created, deleted)
  expect(approve).toHaveBeenCalledTimes(1)
  for (const part of ['-modified', '--- a/new\n+++ /dev/null', '+previous']) {
    expect(approve.mock.calls[0][1]).toContain(part)
  }
  expect(readFileSync(file('edited'), 'utf8')).toBe(original)
  expect(statSync(file('edited')).mode & 0o777).toBe(0o700)
  expect(existsSync(file('new'))).toBe(false)
  expect(readFileSync(file('removed'), 'utf8')).toBe('previous')
  expect(statSync(file('removed')).mode & 0o777).toBe(deleted.before?.mode)
  await expect(restore(edit, created, deleted)).rejects.toThrow('已更改')
  expect(approve).toHaveBeenCalledTimes(1)
})

mac('checks all versions before and after approval before touching any path', async () => {
  const { file, approve, revision, restore } = await setup()
  const first = revision('first', 'one', 'two')
  const second = revision('second', 'three', 'four')
  approve.mockImplementationOnce(async () => {
    writeFileSync(file('second'), 'edited by user')
    return true
  })
  await expect(restore(first, second)).rejects.toThrow('已更改')
  await expect(restore(first, second)).rejects.toThrow('已更改')
  expect(approve).toHaveBeenCalledTimes(1)
  expect(readFileSync(file('first'), 'utf8')).toBe('two')
  expect(readFileSync(file('second'), 'utf8')).toBe('edited by user')
})

mac('refuses links, duplicate paths, credentials and a replaced parent for a deleted file', async () => {
  const { file, approve, revision, restore } = await setup()
  mkdirSync(file('notes'))
  const deleted = revision('notes/note', 'contents', null)
  symlinkSync(file('notes'), file('alias'))
  for (const path of ['alias/note', '.env', '../note']) {
    await expect(restore({ ...deleted, path })).rejects.toThrow()
  }
  await expect(restore(deleted, deleted)).rejects.toThrow()
  expect(approve).not.toHaveBeenCalled()
  approve.mockImplementationOnce(async () => {
    renameSync(file('notes'), file('moved'))
    mkdirSync(file('notes'))
    return true
  })
  await expect(restore(deleted)).rejects.toThrow('已更改')
  expect(existsSync(file('notes/note'))).toBe(false)
})

mac.each([false, true])('rolls back only proven writes after a mid-batch conflict (edited again: %s)', async raced => {
  const { file, revision, restore } = await setup()
  const first = revision('first', 'one', 'two')
  const second = revision('second', 'three', 'four')
  const publish = changes.publishFile
  vi.spyOn(changes, 'publishFile').mockImplementationOnce((...args) => {
    const result = publish(...args)
    if (raced) writeFileSync(file('first'), 'later edit')
    writeFileSync(file('second'), 'saved during restore')
    return result
  })
  await expect(restore(first, second)).rejects.toThrow(raced ? '无法安全回滚' : '已回滚')
  expect(readFileSync(file('second'), 'utf8')).toBe('saved during restore')
  expect(readFileSync(file('first'), 'utf8')).toBe(raced ? 'later edit' : 'two')
  expect(statSync(file('first')).mode & 0o777).toBe(raced ? first.before?.mode : first.after?.mode)
})
