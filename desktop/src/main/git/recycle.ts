import { lstatSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import type { Confirm } from '../permissions/approval'
import { access, guarded, localToolsAvailable, requireTool, type Project } from '../projects/access'
import { openRepository } from './reader'

type Repository = NonNullable<ReturnType<typeof openRepository>>
const busy = [
  'MERGE_HEAD',
  'MERGE_AUTOSTASH',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'BISECT_START',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'locked',
  'index.lock',
  'HEAD.lock',
  'modules',
]
const limit = 8 * 1024 * 1024

// Adapted from Orca 1.4.214 git/worktrees/removal/worktree-removal-preflight.ts
// and workspaces/removal/worktree-removal-safety.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Do not whitelist generated files here. Even ignored files must survive removal.
async function preflight(git: Repository, root: string) {
  const [registry, status, others, index] = await Promise.all([
    git.run(['worktree', 'list', '--porcelain', '-z'], limit),
    git.run(
      ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=none'],
      limit,
    ),
    // No exclude rules. This also lists ignored files that Git would otherwise delete.
    git.run(['ls-files', '-z', '--others', '--directory'], limit),
    git.run(['ls-files', '-z', '--stage', '-v'], limit),
  ])
  git.current()
  requireTool(
    !busy.some((item) => lstatSync(join(git.git, item), { throwIfNoEntry: false })),
    '工作树被锁定、包含子模块或 Git 操作尚未结束',
  )
  requireTool(!status.length && !others.length, '工作树有未提交、未跟踪或被忽略的文件，请先处理并备份')
  // Lowercase and S flags hide assume-unchanged and skip-worktree entries from status.
  requireTool(
    index
      .toString()
      .split('\0')
      .every((row) => !row || /^H (?:100644|100755|120000) [a-f0-9]+ 0\t/.test(row)),
    '工作树包含子模块、冲突或未核验的索引标记，无法安全回收',
  )
  const rows = registry
    .toString()
    .split('\0\0')
    .filter(Boolean)
    .map((row) => row.split('\0'))
  const marker = 'worktree ' + root
  requireTool(
    rows[0]?.[0] === 'worktree ' + dirname(git.common) && rows[0][0] !== marker,
    '无法确认主仓库，不能回收',
  )
  requireTool(!rows.some(([path]) => path.startsWith(marker + sep)), '该目录内还有已登记的工作树')
  const targets = rows.filter(([path]) => path === marker)
  requireTool(targets.length === 1, '工作树登记已变化，请重新检查')
  const [, head, ref, ...flags] = targets[0]
  requireTool(
    /^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head) &&
      ref?.startsWith('branch refs/heads/') &&
      !/[\p{Cc}\p{Cf}\ufffd]/u.test(ref) &&
      !flags.length,
    '工作树已锁定或未绑定有效的本地分支',
  )
  return { branch: ref.slice('branch refs/heads/'.length), commit: head.slice('HEAD '.length) }
}

export async function recycleWorktree(
  project: Project,
  count: number,
  signal: AbortSignal,
  confirm: Confirm,
  current: () => void,
) {
  return guarded(async () => {
    requireTool(localToolsAvailable, '回收工作树需要 macOS 11 或更高版本')
    const grant = access(project)
    requireTool(grant.worktree, '仅能回收由 Everon 创建的独立工作树')
    const git = openRepository(grant, signal)
    requireTool(git && git.git !== git.common, '不能回收主仓库')
    const before = await preflight(git, project.root)
    const approved = await confirm(
      '回收独立工作树',
      [
        '工作树目录 ' + project.root,
        '保留分支 ' + before.branch,
        '当前提交 ' + before.commit,
        '',
        '将永久删除以上工作树目录、Git 工作树登记及 Everon 中该项目的 ' +
          count +
          ' 条本机任务记录（含会话和变更预览）。',
        '主仓库、Git 分支和提交、第三方 Agent 自身历史均保留。无法撤销。',
      ].join('\n'),
      signal,
    )
    requireTool(approved && !signal.aborted, '已取消回收工作树')
    const now = await preflight(git, project.root)
    requireTool(
      now.branch === before.branch && now.commit === before.commit,
      '确认期间工作树分支或提交发生变化，请刷新',
    )
    current()
    await git.run(['worktree', 'remove', '--', project.root], 1024 * 1024, { remove: true })
    requireTool(
      !lstatSync(project.root, { throwIfNoEntry: false }) && !lstatSync(git.git, { throwIfNoEntry: false }),
      '工作树回收结果无法确认，请检查目录和 Git 登记',
    )
    return before.branch
  })
}
