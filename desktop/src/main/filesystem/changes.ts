import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  openSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { createTwoFilesPatch } from 'diff'
import {
  ask, checkActive, directory, guarded, identity, noFollowAny, requireTool, type Access, type ToolContext,
} from '../projects/access'
import { gitStatus } from '../terminal/git'
import { conflict, recordVersion, snapshot, target, textOnly, type Snapshot } from './files'

function preview(path: string, before: string | null, after: string | null) {
  const diff = createTwoFilesPatch(
    before === null ? '/dev/null' : 'a/' + path, after === null ? '/dev/null' : 'b/' + path,
    before ?? '', after ?? '', undefined, undefined, { context: 3, maxEditLength: 2048, timeout: 100 },
  )
  requireTool(diff && diff.length <= 120 * 1024, '变更过大，请分步修改')
  return diff
}

function publish(
  project: Access, path: string, parent: string, previous: Snapshot | null, content: string | null, ctx: ToolContext,
) {
  const published = publishFile(project, path, parent, previous, content, ctx.signal)
  recordVersion(project, ctx, path, published)
  return published
}

export function publishFile(
  project: Access, path: string, parent: string, previous: Snapshot | null, content: string | null,
  signal: AbortSignal, purpose: 'tool' | 'preview' = 'tool',
  restore?: { mode?: number; published?(): void },
) {
  const { absolute } = target(project, path)
  function verify() {
    requireTool(!signal.aborted, '本机操作已停止')
    requireTool(target(project, path).parent === parent && snapshot(project, path, purpose)?.version === previous?.version, conflict)
  }
  verify()
  if (content === null) {
    requireTool(previous, conflict)
    unlinkSync(absolute)
    restore?.published?.()
    return null
  }

  // Stage all bytes in the same directory. Revalidate after fsync so even a
  // late edit while preparing the replacement is detected before publication.
  const dir = dirname(absolute)
  const temp = join(dir, '.best-change-' + randomUUID())
  const fd = openSync(temp, noFollowAny | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
  const staged = identity(fstatSync(fd, { bigint: true }))
  let renamed = false
  try {
    writeFileSync(fd, content, 'utf8')
    const mode = restore?.mode ?? previous?.mode
    if (mode !== undefined) fchmodSync(fd, mode)
    fsyncSync(fd)
    verify()
    requireTool(identity(lstatSync(temp, { bigint: true })) === staged, conflict)
    if (previous) {
      renameSync(temp, absolute)
      renamed = true
    } else {
      // An exclusive link fails if the target appeared after preview.
      linkSync(temp, absolute)
    }
    restore?.published?.()
  } finally {
    closeSync(fd)
    if (!renamed && directory(dir) === parent && identity(lstatSync(temp, { bigint: true })) === staged) {
      unlinkSync(temp)
    }
  }
  const published = snapshot(project, path, purpose)
  requireTool(published?.text === content && identity(lstatSync(absolute, { bigint: true })) === staged,
    '保存后文件发生变化，请核对实际内容')
  return published
}

export async function write(project: Access, path: string, text: string, ctx: ToolContext) {
  textOnly(text)
  const { parent } = target(project, path)
  const before = snapshot(project, path)
  const readVersion = project.reads.get(ctx)?.get(path)
  if (before) requireTool(readVersion, '覆盖已有文件前请先读取完整内容')
  requireTool(readVersion === before?.version, conflict)
  if (before?.text === text) return '文件内容未变化'

  const diff = preview(path, before?.text ?? null, text)
  const status = await gitStatus(project, path, ctx.signal)
  const header = [project.root, path, status].filter(Boolean).join('\n')
  await ask(ctx, before ? '确认修改文件' : '确认新建文件', header + '\n\n' + diff)
  const after = publish(project, path, parent, before, text, ctx)
  requireTool(after)
  let undone = false
  ctx.changed({
    path, diff,
    revision: { path, parent, before, after },
    undo: next => guarded(async () => {
      checkActive(next)
      requireTool(!undone && snapshot(project, path)?.version === after.version, conflict)
      const reverse = preview(path, text, before?.text ?? null)
      await ask(next, before ? '恢复修改前的内容' : '删除本次新建的文件', project.root + '\n\n' + reverse)
      publish(project, path, parent, after, before?.text ?? null, next)
      undone = true
    }),
  })
  return '已保存 ' + path
}
