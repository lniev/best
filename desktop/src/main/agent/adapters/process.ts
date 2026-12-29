import { spawn } from 'node:child_process'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs'
import which from 'which'
import { sandbox } from '../../terminal/sandbox'
import { AgentError } from '../errors'

export type Program = {
  file: string
  source?: string
  args: string[]
  path: string
  identity: string
  env?: Record<string, string>
}

// ACP launch settings adapted from Orca 1.4.214 (desktop/third-party/orca-LICENSE.txt).
// Never accept a program, flags or environment from workbench IPC.
export const acpLaunch = {
  gemini: {
    name: 'Gemini CLI',
    command: 'gemini',
    args: ['--acp', '--approval-mode', 'default'],
    env: { NO_BROWSER: 'true' },
  },
  qwen: { name: 'Qwen Code', command: 'qwen', args: ['--acp'] },
  kimi: { name: 'Kimi Code', command: 'kimi', args: ['acp'], env: { KIMI_CODE_NO_AUTO_UPDATE: '1' } },
  kiro: {
    name: 'Kiro CLI',
    command: 'kiro-cli',
    args: ['acp', '--agent-engine', 'v3', '--auth-method', 'cli'],
  },
  dsh: { name: 'DeepSeek Harness', command: 'dsh', args: ['--profile', 'acp'] },
}

function nodeBins() {
  const home = join(homedir(), '.nvm/versions/node')
  try {
    return readdirSync(home)
      .filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((v) => join(home, v, 'bin'))
  } catch {
    return []
  }
}

// Orca 1.4.214 system-cli-install-dirs.ts and codex-app-launcher.ts (MIT).
// Keep the user's PATH first. Passive discovery never starts a login shell.
export function discoveryPath(env = process.env) {
  const home = homedir()
  return [
    ...new Set([
      ...(env.PATH ?? '').split(delimiter).filter(isAbsolute),
      join(home, '.local/bin'),
      join(home, '.kimi-code/bin'),
      ...(process.platform === 'win32'
        ? [join(home, 'AppData/Local/Programs/OpenAI/Codex/bin')]
        : ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin']),
      ...nodeBins(),
      join(home, '.volta/bin'),
      join(home, '.asdf/shims'),
      join(home, '.local/share/mise/shims'),
      join(home, process.platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'),
      join(home, '.bun/bin'),
    ]),
  ].join(delimiter)
}

function codexAppPath() {
  const apps = ['ChatGPT.app', 'Codex.app']
  const dirs = ['codex-cli/bin', 'codex-cli/CodexCLI.app/Contents/MacOS', '']
  return dirs
    .flatMap((sub) =>
      [join(homedir(), 'Applications'), '/Applications'].flatMap((root) =>
        apps.map((app) => join(root, app, 'Contents/Resources', sub)),
      ),
    )
    .join(delimiter)
}

function detected(command: string, path: string) {
  if (process.platform === 'win32') {
    // which checks the current working directory first on Windows. Only
    // check absolute candidates and never run a shell to resolve .cmd files.
    for (const dir of path.split(delimiter)) {
      const file = which.sync(join(dir, command + '.exe'), { nothrow: true })
      if (file) return file
    }
    return
  }
  const found = which.sync(command, { nothrow: true, path })
  if (found || command !== 'codex' || process.platform !== 'darwin') return found
  return which.sync(command, { nothrow: true, path: codexAppPath() })
}

export function findProgram(
  id: 'acp' | 'claude' | 'codex' | keyof typeof acpLaunch,
  env = process.env,
  selected?: string,
  path = discoveryPath(env),
): Program | undefined {
  const preset: { command: string; args: string[]; env?: Record<string, string> } | undefined =
    id === 'acp' || id === 'codex' || id === 'claude' ? undefined : acpLaunch[id]
  const command = preset?.command ?? id
  const configured = selected ?? env['BEST_' + id.toUpperCase() + '_PATH']
  try {
    const file = configured ?? (id === 'acp' ? undefined : detected(command, path))
    if (!file || !isAbsolute(file) || /[\0\r\n]/.test(file) || dirname(file).includes(delimiter)) return
    if (
      selected !== undefined &&
      id !== 'acp' &&
      basename(file)
        .toLowerCase()
        .replace(/\.exe$/, '') !== command
    )
      return
    if (process.platform === 'win32' && !/\.(exe|com)$/i.test(file)) return
    const args: unknown = id === 'acp' ? JSON.parse(env.BEST_ACP_ARGS ?? '[]') : (preset?.args ?? [])
    if (
      !Array.isArray(args) ||
      args.length > 64 ||
      !args.every((a) => typeof a === 'string' && a.length <= 2048 && !a.includes('\0'))
    )
      return
    const absolute = realpathSync.native(file)
    accessSync(absolute, constants.X_OK)
    const stat = statSync(absolute)
    if (!stat.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) return
    return {
      file: absolute,
      source: file,
      args,
      path: dirname(file) + delimiter + path,
      identity: fingerprint(absolute),
      env: preset?.env,
    }
  } catch {
    return
  }
}

function fingerprint(file: string) {
  const info = statSync(file, { bigint: true })
  return [info.dev, info.ino, info.size, info.ctimeNs].join('-')
}

export function assertProgramCurrent(program: Program) {
  try {
    if (
      realpathSync.native(program.source ?? program.file) !== program.file ||
      fingerprint(program.file) !== program.identity
    )
      throw new Error()
  } catch {
    throw new AgentError('程序已变化，请刷新 Agent 列表后重试')
  }
}

export function programEnv(program: Program) {
  assertProgramCurrent(program)
  const env: Record<string, string> = { PATH: program.path, HOME: homedir() }
  for (const key of [
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'USER',
    'LOGNAME',
    'USERPROFILE',
    'SystemRoot',
    'TEMP',
    'TMP',
    'APPDATA',
    'LOCALAPPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key]!
  }
  return { ...env, ...program.env }
}

// A provider's consent callbacks do not intercept every tool. The CLI and
// descendants must also be unable to write the selected project. Keep the
// provider's account/session storage outside that tree available to the CLI.
export function readOnlyLauncher(root: string) {
  return restrictedLauncher(root, true, [])
}

function restrictedLauncher(root: string, readOnly: boolean, hiddenSkillRoots: readonly string[]) {
  if (process.platform !== 'darwin') {
    throw new AgentError('此系统无法强制该 Agent 只读，未启动本轮')
  }
  try {
    accessSync(sandbox, constants.X_OK)
    const dFlags: string[] = []
    let profile = '(version 1)(allow default)'
    if (readOnly) {
      profile += '(deny file-write* (subpath (param "ROOT")))'
      dFlags.push('-D', `ROOT=${realpathSync.native(root)}`)
    }
    hiddenSkillRoots.forEach((dir, index) => {
      const key = `SKILLS${index}`
      dFlags.push('-D', `${key}=${dir}`)
      // Kimi must keep root-directory listing access, so only deny reading files beneath it.
      profile += `(deny file-read-data (require-all (subpath (param "${key}")) (require-not (literal (param "${key}")))))`
    })
    return (file: string, args: string[]) => ({
      file: sandbox,
      args: [...dFlags, '-p', profile, file, ...args],
    })
  } catch {
    throw new AgentError(
      readOnly ? '无法启用项目只读保护，未启动本轮' : '无法启用 Kimi 项目技能过滤，未启动本轮',
    )
  }
}

export function launch(
  program: Program,
  cwd: string,
  extra: string[] = [],
  readOnly = false,
  hiddenSkillRoots: readonly string[] = [],
) {
  const grouped = process.platform !== 'win32'
  const args = [...program.args, ...extra]
  const start =
    readOnly || hiddenSkillRoots.length > 0
      ? restrictedLauncher(cwd, readOnly, hiddenSkillRoots)(program.file, args)
      : { file: program.file, args }
  const child = spawn(start.file, start.args, {
    cwd,
    shell: false,
    detached: grouped,
    windowsHide: true,
    env: programEnv(program),
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const closed = new Promise<void>((resolve) => {
    child.once('error', () => resolve())
    child.once('exit', () => resolve())
  })
  child.stdin.on('error', () => {})
  child.stdout.on('error', () => {})
  function kill(signal: NodeJS.Signals) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    try {
      if (grouped) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      /* already exited */
    }
  }
  async function close() {
    child.stdin.end()
    const soft = setTimeout(() => kill('SIGTERM'), 200)
    const hard = setTimeout(() => kill('SIGKILL'), 1500)
    try {
      await closed
    } finally {
      clearTimeout(soft)
      clearTimeout(hard)
      child.stdout.destroy()
    }
  }
  return { child, closed, close }
}
