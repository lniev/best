import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import type { LocalAgentInfo } from '@best/contracts'
import { assertProgramCurrent, programEnv, type Program } from '../adapters/process'
import { AgentError } from '../errors'

export type ProbeResult = Pick<LocalAgentInfo, 'login' | 'checkedAt' | 'version' | 'diagnostic'>

// Orca 1.4.214 background-probe-no-install-env.ts and environment-doctor.ts
// (MIT, desktop/third-party/orca-LICENSE.txt). Never forward project or user arguments.
export const probeEnvironment = {
  MISE_OFFLINE: '1',
  MISE_AUTO_INSTALL: '0',
  MISE_EXEC_AUTO_INSTALL: '0',
  MISE_NOT_FOUND_AUTO_INSTALL: '0',
  AQUA_DISABLE_LAZY_INSTALL: 'true',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_UPDATES: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
}
const signInProbes = {
  codex: ['login', 'status'],
  claude: ['auth', 'status', '--json'],
} as const
type ProbeAgent = keyof typeof signInProbes

// Adapted from Orca's parseCodexCliVersion and parseCliVersion. A recognizable
// banner must precede the second invocation, even for a manually chosen file.
function parseVersion(id: ProbeAgent, output: string): string | undefined {
  const rows = output.split(/\r?\n/).map((line) => line.trim())
  const candidates =
    id === 'codex'
      ? rows
          .filter((line) => /^codex(?:-cli)?\s/i.test(line))
          .map((line) => line.replace(/^codex(?:-cli)?\s+/i, ''))
      : rows
          .filter((line) => /\(Claude Code\)$/i.test(line))
          .map((line) => line.replace(/\s*\(Claude Code\)$/i, ''))
  const versions = candidates.map(
    (value) =>
      /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/i.exec(
        value,
      )?.[1],
  )
  const [version] = versions
  return version && version.length <= 100 && versions.every((v) => v === version) ? version : undefined
}

function readStatus(
  program: Program,
  args: readonly ['--version'] | (typeof signInProbes)[ProbeAgent],
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const env = { ...programEnv(program), ...probeEnvironment }
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      program.file,
      args,
      {
        env,
        cwd: homedir(),
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
        signal,
        timeout: 5000,
        maxBuffer: 64 * 1024,
        killSignal: 'SIGKILL',
      },
      (error, stdout, stderr) => {
        const code = !error ? 0 : !error.killed && typeof error.code === 'number' ? error.code : null
        resolve({ code, stdout, stderr })
      },
    )
    child.stdin?.end()
  })
}

function signIn(id: ProbeAgent, result: Awaited<ReturnType<typeof readStatus>>): ProbeResult['login'] {
  const { stdout, stderr, code } = result
  if (id === 'codex') {
    const text = stdout + '\n' + stderr
    if (code === 0 && /^Logged in (?:with|using)\b/im.test(text)) return 'signed-in'
    if (code === 1 && /^Not logged in\b/im.test(text)) return 'signed-out'
  } else {
    // Claude's status may also include the person's email or organisation.
    // Extract only an explicit boolean, never log or return the raw response.
    const status: unknown = JSON.parse(stdout)
    if (status && typeof status === 'object' && 'loggedIn' in status) {
      if (code === 0 && status.loggedIn === true) return 'signed-in'
      if ((code === 0 || code === 1) && status.loggedIn === false) return 'signed-out'
    }
  }
  return 'unknown'
}

export async function probeAgent(
  id: ProbeAgent,
  program: Program,
  signal: AbortSignal,
): Promise<ProbeResult> {
  let version: string | undefined
  let login: ProbeResult['login'] = 'unknown'
  try {
    const result = await readStatus(program, ['--version'], signal)
    if (result.code === 0) version = parseVersion(id, result.stdout + '\n' + result.stderr)
    if (version) {
      const status = await readStatus(program, signInProbes[id], signal)
      assertProgramCurrent(program)
      login = signIn(id, status)
    }
  } catch (error) {
    // Errors from execFile include stderr. Only fixed diagnostics may leave Main.
    if (error instanceof AgentError) version = undefined
  }
  signal.throwIfAborted()
  const diagnostic = !version
    ? '无法确认程序版本，请检查安装路径并刷新列表'
    : login === 'signed-in'
      ? '本机程序报告已登录'
      : login === 'signed-out'
        ? '请在本机程序中登录后重新检测'
        : '已识别版本，无法确认登录状态'
  return { version, login, checkedAt: Date.now(), diagnostic }
}
