import { createTwoFilesPatch } from 'diff'
import {
  ask,
  checkActive,
  guarded,
  localToolsAvailable,
  requireTool,
  ToolError,
  type Access,
  type ToolContext,
} from '../projects/access'
import { publishFile } from './changes'
import { snapshot, target, textOnly, type Snapshot } from './files'

// Main-process only. Neither a displayed patch nor a path supplied by the renderer
// can authorize a restore. An absent file is distinct from an empty one.
export type FileRevision = {
  path: string
  parent: string
  before: Snapshot | null
  after: Snapshot | null
}

export function revisionPatch({ path, before, after }: FileRevision): string {
  const patch = createTwoFilesPatch(
    before ? 'a/' + path : '/dev/null',
    after ? 'b/' + path : '/dev/null',
    before?.text ?? '',
    after?.text ?? '',
    undefined,
    undefined,
    { context: 3, maxEditLength: 8192, timeout: 150 },
  )
  requireTool(patch && patch.length <= 512 * 1024, '文件差异过大，无法完整预览')
  return patch
}

function verify(project: Access, { path, parent, after }: FileRevision) {
  const current = snapshot(project, path, 'preview')
  requireTool(
    target(project, path).parent === parent &&
      current?.version === after?.version &&
      current?.mode === after?.mode &&
      current?.text === after?.text,
    path + ' 或所在目录已更改，请重新核对文件',
  )
}

function restoreTitle({ before, after }: FileRevision) {
  if (!before) return '删除本次新建的文件'
  return after ? '恢复修改前的内容' : '恢复本次删除的文件'
}

function reversePreview(files: readonly FileRevision[]) {
  const previews: string[] = []
  let size = 0
  for (const file of files) {
    const { before, after, path } = file
    const mode = before && before.mode !== after?.mode ? ' · 权限 ' + before.mode.toString(8) : ''
    const patch = revisionPatch({ ...file, before: after, after: before })
    const preview = restoreTitle(file) + ' · ' + path + mode + '\n' + patch
    size += preview.length
    requireTool(size <= 1024 * 1024, '变更过大，请分文件撤销')
    previews.push(preview)
  }
  return previews.join('\n')
}

function apply(project: Access, file: FileRevision, signal: AbortSignal, published?: () => void) {
  const { path, parent, before, after } = file
  const restored = publishFile(project, path, parent, after, before?.text ?? null, signal, 'preview', {
    mode: before?.mode,
    published,
  })
  requireTool(restored?.mode === before?.mode, '无法完整恢复文件权限')
  return { path, parent, before: after, after: restored }
}

// Adapted from Orca 1.4.214 git-checkpoint-restore-preflight.ts,
// rewind-checkpoint-restore-transaction.ts and git-checkpoint-raw-backup.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Use Best's in-memory revisions
// as the byte backups and roll back in reverse order only while ownership holds.
export async function restoreFiles(
  project: Access,
  revisions: readonly FileRevision[],
  context: ToolContext,
) {
  return guarded(async () => {
    checkActive(context)
    requireTool(localToolsAvailable, '当前系统不支持本机文件还原')
    requireTool(revisions.length && revisions.length <= 128, '未找到可撤销的变更或文件过多')
    const files = revisions.map(({ path, parent, before, after }) => ({
      path,
      parent,
      before: before && { ...before },
      after: after && { ...after },
    }))
    const seen = new Set<string>()
    for (const file of files) {
      const key = file.path.normalize().toLowerCase()
      requireTool(!seen.has(key) && (file.before || file.after), '变更路径重复或记录不完整')
      seen.add(key)
      if (file.before) {
        textOnly(file.before.text, 'preview')
        requireTool(Number.isInteger(file.before.mode) && file.before.mode >= 0 && file.before.mode <= 0o777)
      }
      verify(project, file)
    }
    const title = files.length > 1 ? '撤销本轮 ' + files.length + ' 个文件的变更' : restoreTitle(files[0])
    await ask(context, title, project.root + '\n\n' + reversePreview(files))
    for (const file of files) verify(project, file)

    const backups: FileRevision[] = []
    // If a write commits but its ownership check fails, never guess that the
    // now-current bytes still belong to us. Report the incomplete recovery.
    let unverified = false
    try {
      for (const file of files) {
        backups.push(
          apply(project, file, context.signal, () => {
            unverified = true
          }),
        )
        unverified = false
      }
      for (const entry of backups) verify(project, entry)
    } catch (error) {
      let incomplete = unverified
      const recovery = new AbortController()
      for (const entry of backups.toReversed()) {
        try {
          verify(project, entry)
          verify(project, apply(project, entry, recovery.signal))
        } catch {
          incomplete = true
        }
      }
      if (incomplete) throw new ToolError('撤销中断，部分文件无法安全回滚，请检查磁盘上的文件')
      if (backups.length) throw new ToolError('撤销中断，已回滚本次操作，请重新核对文件')
      throw error
    }
  })
}
