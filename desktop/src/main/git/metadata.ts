import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { directory, readFlags, requireTool, ToolError, type Access } from '../projects/access'

const invalid = 'Git 工作树登记已变更或不可信，请检查原仓库和工作树'

// A .git file is data to verify, never an instruction to follow a path.
// Require the expected link in both directions and a fixed common directory.
function exactFile(path: string, contents: string) {
  const expected = Buffer.from(contents + '\n')
  const fd = openSync(path, readFlags)
  try {
    const info = fstatSync(fd)
    requireTool(info.isFile() && info.nlink === 1 && info.size === expected.length, invalid)
    const body = Buffer.alloc(expected.length)
    requireTool(readSync(fd, body) === expected.length && body.equals(expected), invalid)
  } finally {
    closeSync(fd)
  }
}

function adminPath(common: string, root: string) {
  return join(common, 'worktrees', basename(root))
}

export function checkWorktree(root: string, link: NonNullable<Access['worktree']>) {
  const admin = adminPath(link.common, root)
  try {
    requireTool(
      basename(link.common) === '.git' &&
        dirname(dirname(link.common)) === dirname(root) &&
        directory(link.common) === link.commonIdentity &&
        directory(admin) === link.adminIdentity,
      invalid,
    )
    exactFile(join(root, '.git'), 'gitdir: ' + admin)
    exactFile(join(admin, 'gitdir'), join(root, '.git'))
    exactFile(join(admin, 'commondir'), '../..')
    return admin
  } catch {
    throw new ToolError(invalid)
  }
}

// Only a just-created checkout can supply a binding to the catalog. Reopening
// an arbitrary folder containing a gitfile grants no external metadata access.
const created = new WeakMap<
  Access,
  Map<string, { identity: string; link: NonNullable<Access['worktree']> }>
>()

export function registerWorktree(source: Access, root: string, common: string, branch: string) {
  const link = {
    common,
    commonIdentity: directory(common),
    adminIdentity: directory(adminPath(common, root)),
  }
  const admin = checkWorktree(root, link)
  exactFile(join(admin, 'HEAD'), 'ref: refs/heads/' + branch)
  const pending = created.get(source) ?? new Map()
  pending.set(root, { identity: directory(root), link })
  created.set(source, pending)
}

export function takeWorktree(source: Access, root: string) {
  const entry = created.get(source)?.get(root)
  created.get(source)?.delete(root)
  requireTool(entry && entry.identity === directory(root), invalid)
  checkWorktree(root, entry.link)
  return entry.link
}

export function repositoryPaths(project: Access) {
  const marker = join(project.root, '.git')
  const common = project.worktree?.common ?? marker
  const info = lstatSync(marker, { throwIfNoEntry: false })
  if (!info && !project.worktree) return
  requireTool(
    project.worktree || info?.isDirectory(),
    '无法安全读取 Git 元数据，仅支持普通仓库或由 Everon 创建的独立工作树',
  )
  const git = project.worktree ? checkWorktree(project.root, project.worktree) : marker
  const original = directory(git)
  for (const base of new Set([common, git])) {
    for (const name of [
      'config',
      'config.worktree',
      'index',
      'HEAD',
      'objects',
      'refs',
      'logs',
      'worktrees',
      'commondir',
    ]) {
      const entry = lstatSync(join(base, name), { throwIfNoEntry: false })
      requireTool(
        !entry || ((name !== 'commondir' || base !== common) && !entry.isSymbolicLink()),
        'Git 元数据使用了外部目录或链接',
      )
    }
  }
  return {
    git,
    common,
    current() {
      project.current()
      if (project.worktree) checkWorktree(project.root, project.worktree)
      requireTool(directory(git) === original, 'Git 仓库已变化，请刷新')
    },
  }
}
