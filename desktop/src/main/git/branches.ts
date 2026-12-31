import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { branchCommandSchema, branchListSchema, type BranchCommand, type BranchList } from '@best/contracts'
import type { Confirm } from '../permissions/approval'
import {
  access,
  directory,
  guarded,
  localToolsAvailable,
  requireTool,
  ToolError,
  type Project,
} from '../projects/access'
import { registerWorktree } from './metadata'
import { openRepository } from './reader'

type Repository = NonNullable<ReturnType<typeof openRepository>>
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const active = new Set<string>()

// Linked checkouts have independent working files but share refs and the
// worktree registry. Hold the same slot through confirmation for all Git writes.
export async function withRepositoryWrite<T>(common: string, write: () => Promise<T>) {
  requireTool(!active.has(common), '该仓库正在执行其他 Git 操作')
  active.add(common)
  try {
    return await write()
  } finally {
    active.delete(common)
  }
}

function repository(project: Project, signal: AbortSignal) {
  requireTool(localToolsAvailable, '分支与工作树需要 macOS 11 或更高版本')
  const git = openRepository(access(project), signal)
  requireTool(git, '当前目录不是 Git 仓库')
  return git
}

// Adapted from Orca src/main/git/worktrees/checkout/branch-switch-target.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Never expose working paths.
// Check the complete status, including files not displayed by the file tree.
async function state(git: Repository) {
  const [status, refs] = await Promise.all([
    git.run(
      [
        'status',
        '--porcelain=v2',
        '-z',
        '--branch',
        '--no-ahead-behind',
        '--no-renames',
        '--untracked-files=normal',
        '--ignore-submodules=none',
      ],
      8 * 1024 * 1024,
    ),
    git.run(
      [
        'for-each-ref',
        '--count=5001',
        '--format=%(refname)%09%(objectname)%09%(symref)%09%(if)%(worktreepath)%(then)yes%(end)',
        'refs/heads/',
      ],
      8 * 1024 * 1024,
    ),
  ])
  const heads = new Map<string, { hash: string; checkedOut: boolean }>()
  const lines = refs.toString().split('\n').filter(Boolean)
  requireTool(lines.length <= 5000, '分支过多，暂不支持超过 5000 个本地分支')
  for (const line of lines) {
    const [ref, hash, symbolic, occupied] = line.split('\t')
    if (symbolic) continue
    requireTool(
      ref.startsWith('refs/heads/') && oid.test(hash) && !ref.includes('\ufffd'),
      '无法读取分支，请检查分支名称',
    )
    heads.set(ref.slice('refs/heads/'.length), { hash, checkedOut: occupied === 'yes' })
  }
  const rows = status.toString().split('\0')
  const name = rows.find((row) => row.startsWith('# branch.head '))?.slice('# branch.head '.length)
  const hash = rows.find((row) => row.startsWith('# branch.oid '))?.slice('# branch.oid '.length)
  const current = name === '(detached)' ? undefined : name
  const dirty = rows.some((row) => row && !row.startsWith('# '))
  return { current, hash, dirty, heads }
}

export async function branches(project: Project, signal: AbortSignal): Promise<BranchList> {
  return guarded(async () => {
    const git = repository(project, signal)
    const { current, dirty, heads } = await state(git)
    return branchListSchema.parse({
      current,
      dirty,
      linked: git.git !== git.common,
      branches: Array.from(heads, ([name, { checkedOut }]) => ({ name, checkedOut })),
    })
  })
}

const pending = [
  'MERGE_HEAD',
  'REVERT_HEAD',
  'CHERRY_PICK_HEAD',
  'BISECT_START',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'index.lock',
]

async function check(git: Repository, command: BranchCommand) {
  const { op, branch } = command
  const { heads, current, hash, dirty } = await state(git)
  requireTool(hash && oid.test(hash), '请先为仓库创建首次提交')
  if (op !== 'createWorktree') requireTool(!dirty, '项目有未提交或未跟踪的更改，请先处理或创建独立工作树')
  requireTool(
    !pending.some((name) => lstatSync(join(git.git, name), { throwIfNoEntry: false })),
    '仓库正在合并、变基或执行其他 Git 操作，请先完成',
  )
  const target = heads.get(branch)
  if (op === 'switchBranch') {
    requireTool(target, '本地分支不存在，请刷新')
    requireTool(!target.checkedOut && current !== branch, '分支已在工作树中使用，请选择其他分支')
  } else {
    requireTool(!target && current !== branch, '本地分支已存在，请更换名称')
    requireTool(heads.size < 5000, '已达到 5000 个本地分支的上限')
  }
  const config = await git.run(['config', '--null', '--name-only', '--list'], 1024 * 1024)
  requireTool(
    !config
      .toString()
      .split('\0')
      .some((name) => /^(?:filter\.|hook\.|core\.worktree$|extensions\.relativeworktrees$)/i.test(name)),
    '仓库使用了不支持的外部过滤器、钩子或工作树配置',
  )
  return { current, hash, target: target?.hash }
}

// Adapted from Orca git/worktrees/{checkout/branch-switch,creation/worktree-add}.
// Serialize through confirmation and re-check the exact source and destination
// commits. Never force-checkout, track a remote, discard edits or retry.
export async function changeBranch(
  project: Project,
  command: BranchCommand,
  signal: AbortSignal,
  confirm: Confirm,
): Promise<string | undefined> {
  return guarded(async () => {
    requireTool(branchCommandSchema.safeParse(command).success, '分支名无效')
    const { op, branch } = command
    const git = repository(project, signal)
    return withRepositoryWrite(git.common, async () => {
      const validated = await git.run(['check-ref-format', '--branch', branch], 2048).catch(() => {
        throw new ToolError('分支名无效')
      })
      requireTool(validated.toString() === branch + '\n', '分支名无效')
      const before = await check(git, command)
      const parent = dirname(project.root)
      const parentId = directory(parent)
      const slug =
        branch
          .replace(/[^a-zA-Z0-9_-]+/g, '-')
          .slice(0, 48)
          .replace(/^-+|-+$/g, '') || 'worktree'
      const target =
        op === 'createWorktree' ? join(parent, 'best-' + slug + '-' + randomUUID().slice(0, 10)) : undefined
      const title = target
        ? '创建并授权独立工作树'
        : op === 'switchBranch'
          ? '切换本地分支'
          : '创建并切换本地分支'
      const detail = [
        '当前项目 ' + project.root,
        '当前版本 ' + (before.current ?? 'HEAD') + ' · ' + before.hash.slice(0, 12),
        '目标分支 ' + branch + (before.target ? ' · ' + before.target.slice(0, 12) : ''),
        target
          ? '新目录 ' +
            target +
            '\n\n将登记工作树并授权 Everon 使用新目录和共享 Git 元数据。仅检出当前提交，未提交内容保留在原项目。'
          : '将更新当前目录与 Git 元数据，不自动暂存或提交文件。',
      ].join('\n')
      const approved = await confirm(title, detail, signal)
      git.current()
      requireTool(approved, '已取消 Git 操作')
      const now = await check(git, command)
      requireTool(
        before.hash === now.hash && before.target === now.target && before.current === now.current,
        '确认期间 Git 分支发生变化，请刷新',
      )
      if (target) {
        requireTool(
          directory(parent) === parentId &&
            !lstatSync(target, { throwIfNoEntry: false }) &&
            !lstatSync(join(git.common, 'worktrees', basename(target)), { throwIfNoEntry: false }),
          '工作树目标已变化，请重新创建',
        )
        await git.run(['worktree', 'add', '--no-track', '-b', branch, target, before.hash], 1024 * 1024, {
          target,
        })
        registerWorktree(access(project), target, git.common, branch)
        return target
      }
      const args = ['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules']
      if (op === 'createBranch') args.push('--no-track', '-c', branch, before.hash)
      else args.push(branch)
      await git.run(args, 1024 * 1024, 'switch')
      const result = await state(git)
      requireTool(
        result.current === branch && result.hash === (before.target ?? before.hash),
        '分支可能已变化，请刷新并核对工作区',
      )
    })
  })
}
