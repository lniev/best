import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { gitCommandSchema, type GitCommand } from '@best/contracts'
import { createTwoFilesPatch } from 'diff'
import { reviewable } from '../filesystem/explorer'
import { snapshot } from '../filesystem/files'
import type { Confirm } from '../permissions/approval'
import {
  access,
  guarded,
  localToolsAvailable,
  requireTool,
  ToolError,
  type Project,
} from '../projects/access'
import { GitConflictExit, openRepository } from './reader'

type Repository = NonNullable<ReturnType<typeof openRepository>>
type Merge = Extract<GitCommand, { op: 'merge' }>
type Resolve = Extract<GitCommand, { op: 'resolve' }>
const limit = 8 * 1024 * 1024
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const changed = '确认期间分支、合并或文件发生变化，请刷新后重试'
const diffArgs = [
  'diff',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--no-renames',
  '--ignore-submodules=none',
]

function repository(project: Project, signal: AbortSignal) {
  requireTool(localToolsAvailable, '合并操作需要 macOS 11 或更高版本')
  const git = openRepository(access(project), signal)
  requireTool(git, '当前项目不是 Git 仓库')
  return git
}

// Adapted from Orca 1.4.214 git/source-control/mutations/{git-conflict-operation,
// operation-run-identity}.ts (MIT, desktop/third-party/orca-LICENSE.txt).
// Repeating a merge of the same two commits creates a different marker.
function mergeIdentity(git: Repository) {
  git.current()
  const info = lstatSync(join(git.git, 'MERGE_HEAD'), { bigint: true, throwIfNoEntry: false })
  if (!info) return
  requireTool(info.isFile() && info.nlink === 1n && info.size <= 65n, '不支持多个合并目标或异常合并标识')
  return [info.ino, info.birthtimeNs, info.ctimeNs, info.mtimeNs].join(':')
}

async function checkOperation(git: Repository) {
  const pending = [
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_START',
    'sequencer',
    'rebase-apply',
    'rebase-merge',
    'MERGE_AUTOSTASH',
    'index.lock',
  ]
  requireTool(
    !pending.some((name) => lstatSync(join(git.git, name), { throwIfNoEntry: false })),
    '仓库正在处理其他 Git 操作，请先完成',
  )
  const names = await git.run(['config', '--null', '--name-only', '--list'], 1024 * 1024)
  requireTool(
    !names
      .toString()
      .split('\0')
      .some((name) =>
        /^(?:hook\.|filter\.|core\.worktree$|branch\..*\.mergeoptions$|merge\..*\.driver$|extensions\.relativeworktrees$)/i.test(
          name,
        ),
      ),
    '不支持自定义合并命令、过滤器或外置工作树配置',
  )
}

// Orca shared/git/status/git-status-conflict-entries.ts, parseUnmergedStageRecord.
// Retain the object id as well, so a decision is tied to these exact versions.
async function unmerged(git: Repository, path?: string) {
  const bytes = await git.run(['ls-files', '--unmerged', '-z', ...(path ? ['--', path] : [])], limit)
  const files = new Map<string, Map<number, { mode: string; oid: string }>>()
  for (const record of bytes.toString().split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    const [mode, oid, stageField] = record.slice(0, tab).split(' ')
    const stage = Number(stageField)
    const file = record.slice(tab + 1)
    requireTool(tab > 0 && file && objectId.test(oid) && [1, 2, 3].includes(stage), '无法识别冲突记录')
    const entries = files.get(file) ?? new Map()
    entries.set(stage, { mode, oid })
    files.set(file, entries)
  }
  return files
}

export async function mergeState(project: Project, signal: AbortSignal) {
  return guarded(async () => {
    const git = repository(project, signal)
    const marker = mergeIdentity(git)
    const conflicts = (await unmerged(git)).size
    requireTool(marker === mergeIdentity(git), changed)
    return { merging: !!marker, conflicts }
  })
}

async function plan(git: Repository, branch: string) {
  requireTool(!mergeIdentity(git), '请先完成或取消当前合并')
  await checkOperation(git)
  const ref = 'refs/heads/' + branch
  const [refs, status, flags] = await Promise.all([
    git.run(['for-each-ref', '--format=%(refname)%09%(objectname)%09%(symref)', ref], limit),
    git.run(
      [
        'status',
        '--porcelain=v2',
        '--branch',
        '--no-ahead-behind',
        '-z',
        '--untracked-files=normal',
        '--ignore-submodules=none',
      ],
      limit,
    ),
    git.run(['ls-files', '-v', '-z'], limit),
  ])
  // "status" alone can hide local edits behind skip-worktree or assume-unchanged.
  requireTool(
    !flags
      .toString()
      .split('\0')
      .some((row) => /^[Sa-z] /.test(row)),
    '仓库存在跳过检查的文件，无法确认工作区干净',
  )
  const row = refs
    .toString()
    .split('\n')
    .find((line) => line.startsWith(ref + '\t'))
  requireTool(row, '目标本地分支不存在，请刷新')
  const [, tip, symbolic] = row.split('\t')
  requireTool(!symbolic && objectId.test(tip), '不支持符号分支')
  const rows = status.toString().split('\0')
  const current = rows.find((line) => line.startsWith('# branch.head '))?.slice('# branch.head '.length)
  const hash = rows.find((line) => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length)
  requireTool(
    current && current !== '(detached)' && hash && objectId.test(hash),
    '请切换到已有提交的本地分支',
  )
  requireTool(current !== branch, '不能将当前分支合并到自身')
  requireTool(
    rows.every((row) => !row || row.startsWith('# ')),
    '项目有未提交或未跟踪的更改，请先处理',
  )
  const range = hash + '...' + tip
  const [raw, ignored, stats] = await Promise.all([
    git.run([...diffArgs, '--raw', '-z', range, '--'], limit),
    git.run(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], limit),
    git.run([...diffArgs, '--numstat', '-z', range, '--'], limit),
  ])
  requireTool(
    !stats
      .toString()
      .split('\0')
      .some((entry) => entry.startsWith('-\t-\t')),
    '来源分支含二进制变更，请使用外部 Git 核对',
  )
  const normalize = (path: string) => path.normalize().toLowerCase()
  const excluded = new Set(
    ignored
      .toString()
      .split('\0')
      .map((f) => normalize(f.replace(/\/$/, ''))),
  )
  const files: string[] = []
  const changes = raw.toString().split('\0')
  for (let index = 0; index < changes.length - 1; index += 2) {
    const path = changes[index + 1]
    requireTool(
      /^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(changes[index]) && reviewable(path),
      '来源分支含不可审阅路径、链接或子模块，请使用外部 Git 核对',
    )
    const parts = normalize(path).split('/')
    requireTool(
      !parts.some((_, i) => excluded.has(parts.slice(0, i + 1).join('/'))),
      '合并将覆盖忽略文件，请先处理',
    )
    files.push(path)
  }
  return { current, hash, tip, files }
}

export async function mergeBranch(
  project: Project,
  command: Merge,
  signal: AbortSignal,
  confirm: Confirm,
): Promise<'merged' | 'pending' | 'conflict' | 'unchanged'> {
  return guarded(async () => {
    requireTool(gitCommandSchema.safeParse(command).success, '分支名无效')
    const { branch } = command
    const git = repository(project, signal)
    const before = await plan(git, branch)
    if (before.hash === before.tip) return 'unchanged'
    const detail = [
      project.root,
      '当前分支 ' + before.current + ' · ' + before.hash.slice(0, 12),
      '合入分支 ' + branch + ' · ' + before.tip.slice(0, 12),
      '将更新当前工作区和暂存区。请审阅结果并单独提交，或取消合并。',
      '合入分支的变更路径 ' + before.files.length + ' 项',
      ...before.files.slice(0, 100),
      before.files.length > 100 ? '…' : '',
    ].join('\n')
    requireTool(await confirm('合并本地分支', detail, signal), '已取消 Git 操作')
    const now = await plan(git, branch)
    requireTool(now.current === before.current && now.hash === before.hash && now.tip === before.tip, changed)
    try {
      // Pin the input commit. A moving branch name must not change what is merged.
      await git.run(
        [
          'merge',
          '--no-ff',
          '--no-commit',
          '--no-edit',
          '--no-autostash',
          '--no-overwrite-ignore',
          '--strategy=ort',
          '--',
          before.tip,
        ],
        limit,
        'merge',
      )
    } catch (error) {
      if (!(error instanceof GitConflictExit)) throw error
      const state = await mergeState(project, signal)
      if (state.merging && state.conflicts) return 'conflict'
      throw new ToolError('未能合并，请检查仓库和文件状态')
    }
    return mergeIdentity(git) ? 'pending' : 'unchanged'
  })
}

async function runIdentity(git: Repository) {
  const marker = mergeIdentity(git)
  requireTool(marker, '当前没有待处理的合并')
  await checkOperation(git)
  const [head, source] = await Promise.all(
    ['HEAD', 'MERGE_HEAD'].map((name) => git.run(['rev-parse', '--verify', name], 128)),
  )
  const values = [head, source].map((value) => value.toString().trim())
  requireTool(values.every((hash) => objectId.test(hash)) && marker === mergeIdentity(git), changed)
  return [marker, ...values].join(':')
}

async function abortPlan(git: Repository) {
  const id = await runIdentity(git)
  const [disk, index, stages, paths] = await Promise.all([
    git.run([...diffArgs, '--full-index', '--binary', 'HEAD', '--'], limit),
    git.run([...diffArgs, '--raw', '--no-abbrev', '--cached', '-z', 'HEAD', '--'], limit),
    git.run(['ls-files', '-u', '-z'], limit),
    git.run([...diffArgs, '--name-only', '-z', 'HEAD', '--'], limit),
  ])
  requireTool(id === (await runIdentity(git)), changed)
  const hash = createHash('sha256').update(id).update(disk).update(index).update(stages).digest('hex')
  const names = new Set(paths.toString().split('\0').filter(Boolean))
  const staged = index.toString().split('\0')
  for (let i = 1; i < staged.length; i += 2) names.add(staged[i])
  return { hash, paths: [...names] }
}

export async function abortMerge(project: Project, signal: AbortSignal, confirm: Confirm) {
  return guarded(async () => {
    const git = repository(project, signal)
    const before = await abortPlan(git)
    const detail = [
      project.root,
      '将调用 git merge --abort。合并引入的更改、已保存的冲突处理和合并期间暂存的修改可能丢失，请先保留需要的内容。',
      '工作区或暂存区与合并前不同的文件 ' + before.paths.length + ' 项',
      ...before.paths.slice(0, 100).map((p) => JSON.stringify(p)),
      before.paths.length > 100 ? '…' : '',
    ].join('\n')
    requireTool(await confirm('取消合并', detail, signal), '已保留当前合并')
    requireTool(before.hash === (await abortPlan(git)).hash, changed)
    await git.run(['merge', '--abort'], limit, 'merge')
    requireTool(!mergeIdentity(git), '取消合并未完成，请检查仓库状态')
  })
}

async function resolution(git: Repository, project: Project, { path, choice }: Resolve) {
  const id = await runIdentity(git)
  const stages = (await unmerged(git, path)).get(path)
  requireTool(stages, '文件已不处于冲突状态')
  requireTool(
    [...stages.values()].every((s) => s.mode === '100644' || s.mode === '100755'),
    '不支持链接或子模块冲突',
  )
  const side = stages.get(choice === 'ours' ? 2 : 3)
  const markerSize =
    choice === 'manual'
      ? Number(
          (await git.run(['check-attr', '-z', 'conflict-marker-size', '--', path], 8192))
            .toString()
            .split('\0')[2],
        )
      : 0
  const working = snapshot(access(project), path, 'preview')
  if (choice === 'manual') {
    requireTool(working, '请先保存解决后的文件')
    const size = Number.isSafeInteger(markerSize) && markerSize > 0 ? Math.min(markerSize, 7) : 7
    const markers = new RegExp(
      '^(?:(?:<{' + size + ',}|>{' + size + ',}|\\|{' + size + ',})(?: .*)?|={' + size + ',})\\r?$',
      'm',
    )
    requireTool(!markers.test(working.text), '文件中仍有冲突标记，请先编辑并保存')
  }
  const version = JSON.stringify([id, [...stages], working?.version])
  return { working, side, ours: stages.get(2), version }
}

export async function resolveFile(project: Project, command: Resolve, signal: AbortSignal, confirm: Confirm) {
  return guarded(async () => {
    const { path, choice } = command
    requireTool(gitCommandSchema.safeParse(command).success && reviewable(path), '不能处理此冲突文件')
    const git = repository(project, signal)
    const before = await resolution(git, project, command)
    const manual = choice === 'manual'
    const left = manual ? (before.ours ? await git.blob(before.ours.oid) : '') : (before.working?.text ?? '')
    const right = manual ? before.working!.text : before.side ? await git.blob(before.side.oid) : ''
    const patch = createTwoFilesPatch('a/' + path, 'b/' + path, left, right, undefined, undefined, {
      maxEditLength: 8192,
      timeout: 120,
    })
    requireTool(patch && patch.length <= 524288, '冲突差异过大，无法完整展示')
    const action = manual
      ? '按已保存的手工修改标记解决并暂存'
      : (choice === 'ours' ? '采用当前分支' : '采用合入分支') +
        (before.side ? '的完整文件并暂存，替换磁盘内容' : '的删除结果，从工作区移除文件并暂存')
    requireTool(
      await confirm('解决文件冲突', [project.root, path, action, '', patch].join('\n'), signal),
      '未处理冲突',
    )
    requireTool(before.version === (await resolution(git, project, command)).version, changed)
    if (manual) {
      await git.run(['add', '--', path], limit, 'index')
    } else if (before.side) {
      await git.run(['checkout', '--' + choice, '--', path], limit, 'merge')
      await git.run(
        ['update-index', '--add', '--cacheinfo', before.side.mode, before.side.oid, path],
        limit,
        'index',
      )
    } else {
      await git.run(['rm', '--', path], limit, 'merge')
    }
    requireTool(!(await unmerged(git, path)).has(path), '未能标记解决，请刷新冲突状态')
  })
}
