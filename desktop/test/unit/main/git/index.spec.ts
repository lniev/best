import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reviewResultSchema, type GitChange } from '@best/contracts'
import { parsePatch } from 'diff'
import { expect, it } from 'vitest'
import { inspectProject } from '../../../../src/main/git'
import { localToolsAvailable, openProject } from '../../../../src/main/projects/access'

const executable = [
  '/Library/Developer/CommandLineTools/usr/bin/git',
  '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
].find(existsSync)

it.runIf(localToolsAvailable && executable)(
  'reviews HEAD, index and disk separately without writes, hooks or textconv',
  async () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'best-git-review-'))
    try {
      const git = (...args: string[]) =>
        execFileSync(executable!, args, {
          cwd: root,
          encoding: 'utf8',
          env: {
            HOME: root,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_DIR: join(root, '.git'),
            GIT_WORK_TREE: root,
            GIT_AUTHOR_NAME: 'Fixture',
            GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
            GIT_COMMITTER_NAME: 'Fixture',
            GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
          },
        }).trim()
      const write = (path: string, text: string) => writeFileSync(join(root, path), text + '\n')
      git('init', '-q', '-b', 'sample')
      git('config', 'core.precomposeunicode', 'true')
      write('both.txt', 'base')
      write('old name.md', 'unchanged')
      write('deleted.txt', 'removed')
      write('gone.txt', 'gone')
      git('add', '.')
      git('update-ref', 'HEAD', git('commit-tree', git('write-tree'), '-m', 'fixture'))
      renameSync(join(root, 'old name.md'), join(root, 'new name.md'))
      unlinkSync(join(root, 'deleted.txt'))
      write('both.txt', 'index')
      write('added.txt', 'added')
      write('.env', 'private')
      git('add', '-A')
      write('both.txt', 'working')
      write('new name.md', 'after rename')
      write('fresh.txt', 'new file')
      write('价格说明-e\u0301.md', 'unicode filename')
      unlinkSync(join(root, 'gone.txt'))
      symlinkSync('.env', join(root, 'alias'))
      write('.gitattributes', '*.txt diff=external')
      git('config', 'diff.external.textconv', 'touch executed')
      git('config', 'core.fsmonitor', 'touch executed')
      const index = readFileSync(join(root, '.git/index'))
      const project = await openProject(root)
      const projectId = randomUUID()
      const signal = new AbortController().signal
      const result = reviewResultSchema.parse(
        await inspectProject(project, { op: 'status', projectId }, signal),
      )
      expect(result.op).toBe('status')
      if (result.op !== 'status') throw new Error()
      expect(result.branch).toBe('sample')
      expect(result.files).toContainEqual({
        path: 'new name.md',
        previousPath: 'old name.md',
        status: 'renamed',
        stage: 'staged',
      })
      expect(result.files.map((f) => f.path)).not.toContain('.env')
      expect(result.files.map((f) => f.path)).not.toContain('alias')
      const patch = async (path: string, stage: GitChange['stage']) => {
        const diff = reviewResultSchema.parse(
          await inspectProject(project, { op: 'diff', path, stage, projectId }, signal),
        )
        if (diff.op !== 'diff') throw new Error()
        return parsePatch(diff.patch)[0]
      }
      expect((await patch('both.txt', 'staged')).hunks[0].lines).toEqual(['-base', '+index'])
      expect((await patch('both.txt', 'unstaged')).hunks[0].lines).toEqual(['-index', '+working'])
      expect((await patch('new name.md', 'staged')).oldFileName).toBe('a/old name.md')
      expect((await patch('new name.md', 'unstaged')).hunks[0].lines).toEqual(['-unchanged', '+after rename'])
      expect((await patch('deleted.txt', 'staged')).hunks[0].lines).toEqual(['-removed'])
      expect((await patch('gone.txt', 'unstaged')).hunks[0].lines).toEqual(['-gone'])
      expect((await patch('added.txt', 'staged')).hunks[0].lines).toEqual(['+added'])
      expect((await patch('fresh.txt', 'untracked')).hunks[0].lines).toEqual(['+new file'])
      expect((await patch('价格说明-é.md', 'untracked')).hunks[0].lines).toEqual(['+unicode filename'])
      await expect(patch('.env', 'staged')).rejects.toThrow()
      await expect(patch('alias', 'untracked')).rejects.toThrow()
      write('.gitattributes', '*.txt filter=external')
      git('config', 'filter.external.clean', 'touch executed && cat')
      git('config', 'filter.external.required', 'true')
      // Force a content check even on a slow run. With a different byte count
      // Git may mark the file modified from stat alone and skip the filter.
      write('both.txt', 'other') // same length as the staged "index"
      utimesSync(join(root, 'both.txt'), 1, 1)
      await expect(inspectProject(project, { op: 'status', projectId }, signal)).rejects.toThrow('过滤器')
      expect(readFileSync(join(root, '.git/index'))).toEqual(index)
      expect(existsSync(join(root, 'executed'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
