// Adapted from Orca 1.4.214 git/source-control/mutations/{staging,
// staged-commit-context,commit-changes,git-conflict-operation}.ts.
// MIT, desktop/third-party/orca-LICENSE.txt.
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { gitCommandSchema, type GitCommand } from '@best/contracts'
import { createTwoFilesPatch } from 'diff'
import { reviewable } from '../filesystem/explorer'
import { decodeText, snapshot } from '../filesystem/files'
import type { Confirm } from '../permissions/approval'
import {
  access,
  directory,
  guarded,
  localToolsAvailable,
  noFollowAny,
  readFlags,
  requireTool,
  type Project,
} from '../projects/access'
import { openRepository } from './reader'
import { parseStatus } from './status'

type Repository = NonNullable<ReturnType<typeof openRepository>>
type FileCommand = Extract<GitCommand, { op: 'stage' | 'unstage' }>
type Commit = Extract<GitCommand, { op: 'commit' }>
const changed = '确认期间文件、分支或暂存区已变化，请刷新后重新审阅'
const unsupported = '暂存区包含无法完整审阅的路径或文件，请在外部 Git 中核对'
const maxPatch = 512 * 1024
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function repository(project: Project, signal: AbortSignal) {
  requireTool(localToolsAvailable, '暂存和提交需要 macOS 11 或更高版本')
  const git = openRepository(access(project), signal)
  requireTool(git, '当前目录不是 Git 仓库')
  return git
}

function readMetadata(file: string, limit: number) {
  const fd = openSync(file, readFlags)
  try {
    const stat = fstatSync(fd)
    requireTool(stat.isFile() && stat.nlink === 1 && stat.size <= limit, 'Git 元数据不安全或过大')
    const bytes = Buffer.alloc(stat.size)
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset)
      requireTool(read > 0, changed)
      offset += read
    }
    requireTool(fstatSync(fd).size === bytes.length, changed)
    return bytes
  } finally {
    closeSync(fd)
  }
}

// A merge may finish with a tree identical to HEAD. An unrelated sequencer
// must never advance as a side effect of a workbench commit.
async function context(git: Repository) {
  const pending = [
    'index.lock',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'REBASE_HEAD',
    'BISECT_START',
    'sequencer',
    'rebase-apply',
    'rebase-merge',
    'MERGE_AUTOSTASH',
  ]
  const exists = (name: string) => lstatSync(join(git.git, name), { throwIfNoEntry: false })
  requireTool(!pending.some(exists), '仓库正在执行其他 Git 操作，请先完成')
  const marker = exists('MERGE_HEAD')
  const merge = marker ? readMetadata(join(git.git, 'MERGE_HEAD'), 128).toString().trim() : undefined
  requireTool(merge === undefined || oid.test(merge), '不支持多头合并或无效的合并状态')
  const [config, status] = await Promise.all([
    git.run(['config', '--null', '--name-only', '--list'], 1024 * 1024),
    git.run(
      [
        'status',
        '--porcelain=v2',
        '--branch',
        '--no-ahead-behind',
        '--no-renames',
        '-z',
        '--untracked-files=no',
        '--ignore-submodules=all',
      ],
      8 * 1024 * 1024,
    ),
  ])
  requireTool(
    !config
      .toString()
      .split('\0')
      .some((key) => /^(?:filter\.|hook\.|core\.worktree$|extensions\.relativeworktrees$)/i.test(key)),
    '当前仓库使用了不支持的过滤器、钩子或工作树配置',
  )
  const rows = status.toString().split('\0')
  const head = rows.find((row) => row.startsWith('# branch.oid '))?.slice('# branch.oid '.length)
  const branch = rows.find((row) => row.startsWith('# branch.head '))?.slice('# branch.head '.length)
  requireTool(
    head && (head === '(initial)' || oid.test(head)) && branch && !/[\p{Cc}\p{Cf}\ufffd]/u.test(branch),
    '请检查 Git 分支状态',
  )
  return { head, branch, merge, marker: marker && [marker.ino, marker.ctimeMs, marker.birthtimeMs] }
}

async function selected(project: Project, git: Repository, command: FileCommand) {
  const grant = access(project)
  const { path, op } = command
  const unstage = op === 'unstage'
  const { changes } = parseStatus(grant, await git.status())
  const change = changes.find(({ file }) => file.path === path && (file.stage === 'staged') === unstage)
  requireTool(change && change.file.status !== 'conflict', '该变更已消失或需要先解决冲突，请刷新')
  const previous = change.file.previousPath
  const paths = previous ? [previous, path] : [path]
  requireTool(paths.every(reviewable), unsupported)
  const disk = change.after === 'worktree' ? snapshot(grant, path, 'preview') : undefined
  requireTool(change.after !== 'worktree' || disk, changed)
  const [left, right] = await Promise.all([
    git.blob(change.before),
    change.after === 'worktree' ? disk!.text : git.blob(change.after),
  ])
  const patch = createTwoFilesPatch(
    change.before ? 'a/' + (previous ?? path) : '/dev/null',
    change.after ? 'b/' + path : '/dev/null',
    left,
    right,
    undefined,
    undefined,
    { context: 3, maxEditLength: 8192, timeout: 150 },
  )
  requireTool(patch && patch.length <= maxPatch, '差异过大，无法完整确认')
  return { paths, change, version: disk?.version, patch, base: await context(git) }
}

export async function stageFile(
  project: Project,
  command: FileCommand,
  signal: AbortSignal,
  confirm: Confirm,
) {
  return guarded(async () => {
    requireTool(gitCommandSchema.safeParse(command).success && reviewable(command.path), '不允许操作该路径')
    const git = repository(project, signal)
    const before = await selected(project, git, command)
    const unstage = command.op === 'unstage'
    const detail = [
      project.root,
      '分支 ' + before.base.branch,
      before.paths.join(' → '),
      unstage ? '仅更新暂存区，磁盘内容保留。' : '将此文件当前的全部改动加入暂存区。',
      '',
      before.patch,
    ].join('\n')
    const ok = await confirm(unstage ? '取消暂存' : '暂存文件', detail, signal)
    requireTool(ok && !signal.aborted, '已取消操作')
    requireTool(JSON.stringify(before) === JSON.stringify(await selected(project, git, command)), changed)
    // --literal-pathspecs is supplied globally by the runner. Reset treats
    // an unborn HEAD as an empty tree and keeps the working file intact.
    const args = unstage ? ['reset', '--quiet', '--'] : ['add', '--']
    await git.run([...args, ...before.paths], 1024 * 1024, 'index')
  })
}

const diffFlags = [
  'diff',
  '--cached',
  '--no-renames',
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--ignore-submodules=none',
]
async function commitPreview(git: Repository) {
  const base = await context(git)
  requireTool(base.branch !== '(detached)', '请先切换到本地分支再提交')
  const [author, conflicts, raw, signing] = await Promise.all([
    git.identity(),
    git.run(['ls-files', '-u', '-z'], 8 * 1024 * 1024),
    git.run([...diffFlags, '--raw', '-z', '--no-abbrev'], 8 * 1024 * 1024),
    git.run(['config', '--get', '--bool', '--default=false', 'commit.gpgSign'], 64),
  ])
  requireTool(signing.toString().trim() !== 'true', '仓库要求签名提交，请使用支持签名的 Git 客户端')
  requireTool(conflicts.length === 0, '还有未解决的冲突，请先处理并暂存')
  requireTool(raw.length || base.merge, '暂存区没有可以提交的修改')
  // Review the complete index delta, not the UI's bounded, filtered listing.
  const fields = raw.toString().split('\0')
  const names: string[] = []
  for (let i = 0; i < fields.length - 1; i += 2) {
    const path = fields[i + 1]
    const [oldMode, newMode, , , status] = fields[i].slice(1).split(' ')
    requireTool(
      /^[AMD]$/.test(status) &&
        [oldMode, newMode].every((mode) => /^(100644|100755|000000)$/.test(mode)) &&
        !!path &&
        reviewable(path),
      unsupported,
    )
    names.push(path)
  }
  const patch = decodeText(
    await git.run(
      ['-c', 'core.quotePath=false', ...diffFlags, '--patch', '--full-index', '--binary', '--minimal'],
      3 * maxPatch,
    ),
    'preview',
  )
  requireTool(
    !/^GIT binary patch$/m.test(patch) && names.length === (patch.match(/^diff --git /gm) ?? []).length,
    unsupported,
  )
  return { author, base, names, patch }
}

export async function commitStaged(project: Project, command: Commit, signal: AbortSignal, confirm: Confirm) {
  return guarded(async () => {
    requireTool(gitCommandSchema.safeParse(command).success, '请输入提交说明')
    const git = repository(project, signal)
    const index = join(git.git, 'index')
    const readIndex = () => readMetadata(index, 64 * 1024 * 1024)
    const before = await commitPreview(git)
    const staged = readIndex()
    const { base, author, names, patch } = before
    const detail = [
      project.root,
      '分支 ' + base.branch,
      '作者 ' + author.name + ' <' + author.email + '>',
      ...(base.merge ? ['完成合并 ' + base.merge] : []),
      '仅本地提交已暂存内容，不运行钩子、不签名、不推送。',
      '',
      command.message,
      '',
      ...names,
      '',
      patch,
    ].join('\n')
    requireTool(detail.length <= 560000, '暂存的差异过大，无法完整确认')
    const ok = await confirm('提交暂存内容', detail, signal)
    requireTool(ok && !signal.aborted, '已取消提交')
    requireTool(
      JSON.stringify(before) === JSON.stringify(await commitPreview(git)) && readIndex().equals(staged),
      changed,
    )
    // Bind the approved index to the commit even if another Git client starts
    // staging files concurrently. Never rewrite that client's working index.
    git.current()
    const parent = directory(git.git)
    const copy = join(git.git, 'best-index-' + randomUUID())
    const fd = openSync(copy, noFollowAny | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
    try {
      try {
        writeFileSync(fd, staged)
      } finally {
        closeSync(fd)
      }
      await git.run(
        ['commit', '--no-gpg-sign', '--cleanup=verbatim', '-m', command.message],
        1024 * 1024,
        'commit',
        author,
        copy,
      )
    } finally {
      if (directory(git.git) === parent) unlinkSync(copy)
    }
    const newHead = (await git.run(['rev-parse', '--verify', 'HEAD'], 128)).toString().trim()
    requireTool(oid.test(newHead) && newHead !== base.head, '无法核实提交结果，请刷新后检查本地历史')
    return newHead
  })
}
