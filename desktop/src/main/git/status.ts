import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { GitChange } from '@best/contracts'
import { reviewable } from '../filesystem/explorer'
import { requireTool, type Access } from '../projects/access'

// Keep blob ids internal, so a caller can choose only a displayed path and area.
export type Change = { file: GitChange; before: string | null; after: string | null }
const invalid = 'Git 返回了无法识别的文件状态'

function visible(project: Access, path: string) {
  if (!reviewable(path)) return false
  const parts = path.split('/')
  let absolute = project.root
  for (const [i, part] of parts.entries()) {
    absolute = join(absolute, part)
    const stat = lstatSync(absolute, { throwIfNoEntry: false })
    if (!stat) return true // Deleted or renamed away.
    if (i === parts.length - 1) return stat.isFile() && stat.nlink === 1
    if (!stat.isDirectory()) return false
  }
  return false
}

function status(code: string): GitChange['status'] {
  switch (code) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    default:
      return 'modified'
  }
}

// Adapted from Orca 1.4.214 shared/git/status/git-status-porcelain-parser.ts
// and porcelain-v1-records.ts (MIT). -z preserves spaces and delimiters in names.
export function parseStatus(project: Access, [bytes, untracked]: [Buffer, Buffer]) {
  const changes: Change[] = []
  let branch: string | undefined
  let truncated = false
  let offset = 0
  let records = 0
  function field() {
    const end = bytes.indexOf(0, offset)
    requireTool(end >= offset && end - offset <= 8192, invalid)
    const value = bytes.toString('utf8', offset, end)
    offset = end + 1
    return value
  }
  function push(file: GitChange, before: string | null, after: string | null) {
    if (changes.length < 2000) changes.push({ file, before, after })
    else truncated = true
  }
  while (offset < bytes.length) {
    if (++records > 20000 || changes.length >= 2000) {
      truncated = true
      break
    }
    const row = field()
    if (row.startsWith('# ')) {
      if (row.startsWith('# branch.head ')) {
        const value = row.slice('# branch.head '.length)
        if (value.length <= 1024 && !/[\p{Cc}\p{Cf}]/u.test(value)) branch = value
      }
      continue
    }
    const parts = row.split(' ')
    const [kind, xy, sub] = parts
    const conflict = kind === 'u'
    const renamed = kind === '2'
    const start = conflict ? 10 : renamed ? 9 : 8
    requireTool((kind === '1' || renamed || conflict) && parts.length > start && xy.length === 2, invalid)
    const path = parts.slice(start).join(' ')
    const previousPath = renamed ? field() : undefined
    const modes = parts.slice(3, conflict ? 7 : 6)
    if (!sub.startsWith('N') || !modes.every((mode) => /^(000000|100644|100755)$/.test(mode))) continue
    if (!visible(project, path) || (previousPath !== undefined && !visible(project, previousPath))) continue
    if (conflict) {
      // For unmerged entries compare the stage-2 (ours) blob with the worktree.
      push(
        { path, stage: 'unstaged', status: 'conflict' },
        parts[4] === '000000' ? null : parts[8],
        parts[6] === '000000' ? null : 'worktree',
      )
      continue
    }
    const head = parts[3] === '000000' ? null : parts[6]
    const index = parts[4] === '000000' ? null : parts[7]
    if (xy[0] !== '.')
      push(
        {
          path,
          stage: 'staged',
          status: status(xy[0]),
          ...(xy[0] === 'R' && { previousPath }),
        },
        head,
        index,
      )
    if (xy[1] !== '.')
      push(
        {
          path,
          stage: 'unstaged',
          status: status(xy[1]),
          ...(xy[1] === 'R' && { previousPath }),
        },
        index,
        parts[5] === '000000' ? null : 'worktree',
      )
  }
  for (let next = 0; next < untracked.length;) {
    if (++records > 20000 || changes.length >= 2000) {
      truncated = true
      break
    }
    const end = untracked.indexOf(0, next)
    requireTool(end >= next && end - next <= 8192, invalid)
    const path = untracked.toString('utf8', next, end)
    next = end + 1
    if (visible(project, path)) push({ path, stage: 'untracked', status: 'untracked' }, null, 'worktree')
  }
  return { changes, branch, truncated }
}
