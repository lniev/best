import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { inspectProject } from '../../../../src/main/git'
import { access, localToolsAvailable, openProject } from '../../../../src/main/projects/access'
import { snapshot } from '../../../../src/main/filesystem/files'

it.runIf(localToolsAvailable)(
  'lists only direct ordinary files, preserves tool limits and denies escaped previews',
  async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-review-'))
    try {
      const folder = join(root, 'sample')
      mkdirSync(folder)
      mkdirSync(join(folder, 'notes'))
      writeFileSync(join(folder, 'notes/记录.md'), '项目'.repeat(20000))
      writeFileSync(join(folder, 'a10.txt'), Buffer.from([255, 0]))
      writeFileSync(join(folder, 'a2.txt'), 'x'.repeat(512 * 1024 + 1))
      writeFileSync(join(folder, 'credentials.json'), 'private')
      writeFileSync(join(folder, '.env'), 'private')
      writeFileSync(join(root, 'outside'), 'private')
      symlinkSync(root, join(folder, 'link'))
      linkSync(join(root, 'outside'), join(folder, 'hard'))
      const project = await openProject(folder)
      const projectId = randomUUID()
      const controller = new AbortController()
      const inspect = (op: 'tree' | 'file', path: string) =>
        inspectProject(project, { op, projectId, path }, controller.signal)
      await expect(inspect('tree', '')).resolves.toEqual({
        op: 'tree',
        truncated: false,
        entries: [
          { name: 'notes', kind: 'directory' },
          { name: 'a2.txt', kind: 'file' },
          { name: 'a10.txt', kind: 'file' },
        ],
      })
      await expect(inspect('file', 'notes/记录.md')).resolves.toMatchObject({ content: '项目'.repeat(20000) })
      expect(() => snapshot(access(project), 'notes/记录.md')).toThrow('文件过大')
      await expect(inspect('file', 'a10.txt')).rejects.toThrow('UTF-8')
      await expect(inspect('file', 'a2.txt')).rejects.toThrow('文件过大')
      for (const path of ['credentials.json', '.env', 'link/outside', 'hard', '../outside'])
        await expect(inspect('file', path)).rejects.toThrow()
      await expect(inspect('tree', 'link')).rejects.toThrow()
      await expect(
        inspectProject(project, { op: 'status', projectId }, controller.signal),
      ).resolves.toMatchObject({ git: false })
      writeFileSync(join(folder, '.git'), 'gitdir: ../outside')
      await expect(inspectProject(project, { op: 'status', projectId }, controller.signal)).rejects.toThrow(
        '无法安全读取',
      )
      controller.abort()
      await expect(inspect('tree', '')).rejects.toThrow('停止')
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  },
)
