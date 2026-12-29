import { execFile } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { decodeText, previewBytes } from '../filesystem/files'
import { requireTool, ToolError, type Access } from '../projects/access'
import { sandbox, sandboxArgs } from '../terminal/sandbox'
import { repositoryPaths } from './metadata'

const execute = promisify(execFile)
// macOS Git uses iconv's system tables to precompose non-ASCII file names.
const rules = `
(allow process-exec file-read* file-map-executable (literal (param "GIT")))
(allow file-read-data file-read-metadata (subpath "/usr/share/i18n/esdb") (subpath "/usr/share/i18n/csmapper"))
(allow file-read* (subpath (param "COMMON")))`
const refWrites = `
(allow file-write* (subpath (param "REFS")) (subpath (param "LOGS")))`
const switchRules =
  refWrites +
  `
(allow file-write* (subpath (param "ROOT")) (subpath (param "ADMIN")))
(deny file-write* (literal (param "ROOT")))`
// worktree add spawns git branch and git reset internally. No shell,
// network or write access to the source working files is granted.
const worktreeRules =
  refWrites +
  `
(allow process-fork)
(allow file-write* (subpath (param "WORKTREES")))
(allow file-read* file-write* (subpath (param "NEW")))`

const indexRules = `
(allow file-write* (literal (param "INDEX")) (literal (param "LOCK")) (subpath (param "OBJECTS")))`
const commitRules =
  refWrites +
  `
(allow file-write* (subpath (param "ADMIN")) (subpath (param "OBJECTS")))`
const removeRules = `
(allow process-fork)
(allow file-write* (subpath (param "ROOT")) (subpath (param "ADMIN")))`

type Mutation = 'switch' | 'index' | 'commit' | 'merge' | { target: string } | { remove: true }
type Identity = { name: string; email: string }
export class GitConflictExit extends ToolError {}

// Ask Git for the two identity fields only. Never import the user's gitconfig
// into a repository operation, where it could configure shell helpers.
async function globalIdentity(executable: string, key: 'user.name' | 'user.email', signal: AbortSignal) {
  for (const file of [join(homedir(), '.gitconfig'), join(homedir(), '.config/git/config')]) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) continue
    const profile = sandboxArgs(
      { ROOT: file, GIT: executable },
      '(allow process-exec file-read* file-map-executable (literal (param "GIT")))',
    )
    const { stdout } = await execute(
      sandbox,
      [
        ...profile,
        executable,
        '--no-pager',
        'config',
        '--file',
        file,
        '--no-includes',
        '--get',
        '--default=',
        key,
      ],
      {
        signal,
        cwd: '/',
        timeout: 3000,
        maxBuffer: 2048,
        env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' },
      },
    )
    if (stdout.trim()) return stdout.trim()
  }
  return ''
}

export function openRepository(project: Access, signal: AbortSignal) {
  const paths = repositoryPaths(project)
  if (!paths) return
  const { git, common, current: verifyRepository } = paths
  const executable = [
    '/Library/Developer/CommandLineTools/usr/bin/git',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
  ].find(existsSync)
  requireTool(executable, '未找到系统 Git，请检查命令行开发工具')
  const base = { ROOT: project.root, GIT: executable, COMMON: common }
  const options = sandboxArgs(base, rules)

  function current() {
    requireTool(!signal.aborted, '已停止读取项目')
    verifyRepository()
  }

  async function identity(): Promise<Identity> {
    const field = async (key: 'user.name' | 'user.email') => {
      const local = await run(['config', '--no-includes', '--get', '--default=', key], 2048)
      return local.toString().trim() || globalIdentity(executable!, key, signal)
    }
    const [name, email] = await Promise.all([field('user.name'), field('user.email')])
    requireTool(
      [name, email].every((value) => value && !/[<>\p{Cc}\p{Cf}\ufffd]/u.test(value)),
      '请先在仓库中配置有效的 Git user.name 和 user.email',
    )
    return { name, email }
  }

  // Read-only by default. Never accept argv, paths or an identity over IPC.
  // Fork is reserved for Git-internal helpers and may exec only system Git.
  function permissions(mutation?: Mutation) {
    if (!mutation) return options
    const admin = { ...base, ADMIN: git }
    const objects = { ...admin, OBJECTS: join(common, 'objects') }
    const refs = { REFS: join(common, 'refs', 'heads'), LOGS: join(common, 'logs', 'refs', 'heads') }
    if (typeof mutation === 'object') {
      if ('remove' in mutation) {
        requireTool(project.worktree && common !== git, '只能回收已登记的工作树')
        return sandboxArgs(admin, rules + removeRules)
      }
      return sandboxArgs(
        { ...base, ...refs, WORKTREES: join(common, 'worktrees'), NEW: mutation.target },
        rules + worktreeRules,
      )
    }
    if (mutation === 'index')
      return sandboxArgs(
        { ...objects, INDEX: join(git, 'index'), LOCK: join(git, 'index.lock') },
        rules + indexRules,
      )
    if (mutation === 'commit') return sandboxArgs({ ...objects, ...refs }, rules + commitRules)
    if (mutation === 'merge')
      return sandboxArgs(
        { ...objects, ...refs },
        rules + switchRules + '\n(allow process-fork)\n(allow file-write* (subpath (param "OBJECTS")))',
      )
    return sandboxArgs({ ...admin, ...refs }, rules + switchRules)
  }

  async function run(
    args: string[],
    maxBuffer: number,
    mutation?: Mutation,
    author?: Identity,
    index?: string,
  ): Promise<Buffer> {
    if (mutation === 'merge' && args[0] === 'merge' && !args.includes('--abort')) author = await identity()
    current()
    const removing = typeof mutation === 'object' && 'remove' in mutation
    const policy = permissions(mutation)
    try {
      const { stdout } = await execute(
        sandbox,
        [
          ...policy,
          executable!,
          '--no-optional-locks',
          '--literal-pathspecs',
          '--no-pager',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.untrackedCache=false',
          '-c',
          'core.preloadIndex=false',
          '-c',
          'core.bigFileThreshold=2m',
          '-c',
          'diff.renameLimit=400',
          '-c',
          'submodule.recurse=false',
          '-c',
          'checkout.workers=1',
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          '-c',
          'worktree.useRelativePaths=false',
          '-c',
          'rerere.enabled=false',
          '-c',
          'merge.autoStash=false',
          '-c',
          'core.splitIndex=false',
          ...args,
        ],
        {
          cwd: removing ? common : project.root,
          signal,
          timeout: mutation ? 60000 : 10000,
          killSignal: 'SIGKILL',
          maxBuffer,
          encoding: 'buffer',
          env: {
            PATH: dirname(executable!),
            GIT_EXEC_PATH: dirname(executable!),
            GIT_DIR: removing ? common : git,
            ...(index && { GIT_INDEX_FILE: index }),
            ...(author && {
              GIT_AUTHOR_NAME: author.name,
              GIT_AUTHOR_EMAIL: author.email,
              GIT_COMMITTER_NAME: author.name,
              GIT_COMMITTER_EMAIL: author.email,
            }),
            ...(typeof mutation !== 'object' && { GIT_WORK_TREE: project.root }),
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_ATTR_NOSYSTEM: '1',
            GIT_TERMINAL_PROMPT: '0',
            GIT_ALLOW_PROTOCOL: '',
            GIT_NO_REPLACE_OBJECTS: '1',
            GIT_NO_LAZY_FETCH: '1',
            GIT_ALLOC_LIMIT: '64m',
            LC_ALL: 'C',
          },
        },
      )
      return stdout
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        throw new ToolError('Git 输出过大，请缩小变更范围后再查看')
      if (mutation === 'merge' && error instanceof Error && 'code' in error && error.code === 1)
        throw new GitConflictExit('Git 合并未完成，请检查冲突状态')
      if (mutation) throw new ToolError('Git 操作未完成，分支或工作树可能已变化，请刷新并核对文件冲突和权限')
      if (error instanceof Error && 'stderr' in error && Buffer.isBuffer(error.stderr)) {
        // Never forward raw Git diagnostics, which can include paths and configuration.
        const reason = error.stderr.toString('utf8', 0, 4096)
        if (reason.includes('iconv_open(') || reason.includes('precomposed unicode is not supported'))
          throw new ToolError('Git 无法转换文件名编码，请检查 macOS 字符转换表和命令行开发工具')
        if (reason.includes('detected dubious ownership'))
          throw new ToolError('Git 检测到仓库所有者与当前系统用户不一致，请核对目录归属')
      }
      throw new ToolError('无法安全读取 Git 仓库，请检查项目权限、仓库状态和过滤器配置')
    } finally {
      if (!removing) current()
    }
  }

  return {
    git,
    common,
    current,
    identity,
    run,
    // Prune hidden stores and build trees before scanning untracked files.
    // Tracked records retain both sides of a rename for permission checks.
    status: () =>
      Promise.all([
        run(
          [
            'status',
            '--porcelain=v2',
            '-z',
            '--branch',
            '--no-ahead-behind',
            '--renames',
            '--ignore-submodules=all',
            '--untracked-files=no',
          ],
          8 * 1024 * 1024,
        ),
        run(
          [
            'ls-files',
            '-z',
            '--others',
            '--exclude-standard',
            '--exclude=.*',
            ...['node_modules', 'dist', 'build', 'coverage', 'out'].map((name) => '--exclude=' + name + '/'),
          ],
          8 * 1024 * 1024,
        ),
      ]),

    async blob(oid: string | null) {
      if (!oid) return ''
      // Only object ids from porcelain are admitted. No revision expressions,
      // user paths, textconv, attributes or external diff programs.
      requireTool(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid), 'Git 对象标识无效')
      const size = Number((await run(['cat-file', '-s', oid], 128)).toString().trim())
      requireTool(
        Number.isSafeInteger(size) && size >= 0 && size <= previewBytes,
        'Git 文件过大，无法显示差异',
      )
      const bytes = await run(['cat-file', 'blob', oid], previewBytes)
      requireTool(bytes.length === size, 'Git 对象读取不完整，请刷新')
      return decodeText(bytes, 'preview')
    },
  }
}
