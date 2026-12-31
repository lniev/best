import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, type BigIntStats } from 'node:fs'
import { homedir, release, tmpdir } from 'node:os'
import { basename, isAbsolute, join, parse, resolve, sep } from 'node:path'
import type { LocalTask } from '@best/contracts'
import { AgentError } from '../agent/errors'
import type { FileRevision } from '../filesystem/turn-restore'
import type { StoredProject } from '../storage/persistence'

export type Project = Readonly<{ root: string; name: string }>
export type Change = Readonly<{
  path: string
  diff: string
  revision?: FileRevision
  undo(context: ToolContext): Promise<void>
}>
export type ToolContext = {
  signal: AbortSignal
  approve(title: string, detail: string): Promise<boolean>
  approveScript?(name: string, detail: string, identity: string): Promise<'deny' | 'local' | 'internet'>
  permission?: LocalTask['permission']
  output(text: string): void
  changed(change: Change): void
}

export class ToolError extends AgentError {}

export function requireTool(ok: unknown, reason = '项目文件不可访问，请核对目录和授权'): asserts ok {
  if (!ok) throw new ToolError(reason)
}

export async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof AgentError) throw error
    throw new ToolError('本机操作失败，请检查项目、文件权限或运行环境')
  }
}

export function checkActive(ctx: ToolContext) {
  requireTool(!ctx.signal.aborted, '本机操作已停止')
}

export async function ask(ctx: ToolContext, title: string, detail: string) {
  checkActive(ctx)
  const approved = await ctx.approve(title, detail)
  checkActive(ctx)
  requireTool(approved === true, '用户未批准本次操作')
}

// Darwin <sys/fcntl.h>. O_NOFOLLOW only protects the last component.
export const noFollowAny = 0x20000000
export const readFlags = constants.O_RDONLY | constants.O_NONBLOCK | noFollowAny
export const localToolsAvailable = process.platform === 'darwin' && parseInt(release()) >= 20

export function identity(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(':')
}

export function directory(path: string) {
  if (!localToolsAvailable) {
    const info = lstatSync(path, { bigint: true })
    requireTool(info.isDirectory() && info.ino !== 0n && realpathSync.native(path) === path)
    return identity(info)
  }
  const fd = openSync(path, readFlags | constants.O_DIRECTORY)
  try {
    const info = fstatSync(fd, { bigint: true })
    requireTool(info.isDirectory())
    return identity(info)
  } finally {
    closeSync(fd)
  }
}

export type Access = Project & {
  worktree?: StoredProject['worktree']
  current(): void
  reads: WeakMap<ToolContext, Map<string, string>>
}

// A renderer cannot turn a path or a deserialized project into an active grant.
const grants = new WeakMap<Project, Access>()

export function access(project: Project) {
  const grant = grants.get(project)
  requireTool(grant, '请重新选择项目目录')
  grant.current()
  return grant
}

export async function openProject(absolute: string): Promise<Project> {
  return guarded(async () => createProjectGrant(absolute))
}

// Both explicit selection and startup restoration mint a fresh capability.
export function createProjectGrant(absolute: string): Project {
  requireTool(isAbsolute(absolute) && lstatSync(absolute).isDirectory(), '请选择本机文件夹，不能选择链接')
  const selected = process.platform === 'darwin'
    ? resolve(absolute).replace(/^\/(?=tmp\/|var\/)/, '/private/')
    : resolve(absolute)
  const root = realpathSync.native(absolute)
  const name = basename(root)
  const home = homedir()
  const volume = parse(root).root
  const parts = root.slice(volume.length).split(sep)
  requireTool(
    selected.normalize() === root.normalize() && root !== volume &&
      ![home, '/Users', '/private', '/private/var', '/private/tmp'].includes(root) &&
      !(root + sep).startsWith(join(home, 'Library') + sep) &&
      !(root + sep).startsWith(join(home, 'AppData') + sep) &&
      parts.every(part => !part.startsWith('.') && !/\.asar$/i.test(part) && !/[\p{Cc}\p{Cf}:]/u.test(part)),
    '请选择具体的项目文件夹，避开系统目录、隐藏目录及链接',
  )
  return bindDirectory(root, name)
}

// Native CLIs require a cwd even for plain conversation. Never use the last
// project, the user's home, or a path supplied by the renderer as that cwd.
export function createProjectlessGrant(id: string): Project {
  requireTool(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
  const root = join(realpathSync.native(tmpdir()), 'everon-chat-' + id)
  if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 })
  const stat = lstatSync(root)
  requireTool(stat.isDirectory() && realpathSync.native(root) === root &&
    (!process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700)),
    '无项目会话的临时目录不可用')
  return bindDirectory(root, '无项目')
}

function bindDirectory(root: string, name: string) {
  const base = directory(root)
  const project = Object.freeze({ root, name })
  grants.set(project, {
    ...project,
    reads: new WeakMap(),
    current() {
      try {
        if (grants.has(project) && directory(root) === base) return
      } catch {
        // Never forward a platform error containing the project path.
      }
      grants.delete(project)
      throw new ToolError('项目目录已替换，请重新选择项目')
    },
  })
  return project
}

export function releaseProject(project: Project) {
  grants.delete(project)
}
