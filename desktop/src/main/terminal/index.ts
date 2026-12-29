import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import type { LocalAction } from '@best/contracts'
import { conflict, snapshot } from '../filesystem/files'
import { ask, checkActive, requireTool, ToolError, type Access, type ToolContext } from '../projects/access'
import { findNode, sandbox, sandboxArgs, scriptSandboxRules } from './sandbox'
import { loginShell } from './login-shell'
import { preparePackageManagers } from './package-managers'

type Script = Extract<LocalAction, { kind: 'run' }>['script']
const shell = '/bin/bash'

function scriptOf(text: string, name: Script) {
  let script: unknown
  try {
    script = JSON.parse(text)?.scripts?.[name]
  } catch {
    throw new ToolError('无法读取项目根目录 package.json 的脚本')
  }
  requireTool(typeof script === 'string' && script.trim() && script.length <= 4096 &&
    !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(script), '请检查 package.json 中的 ' + name + ' 脚本')
  return script
}

export async function runScript(project: Access, name: Script, ctx: ToolContext) {
  const permission = ctx.permission
  requireTool(permission === undefined || ['full-access', 'workspace-write', 'read-only'].includes(permission), '未知权限模式，无法运行脚本')
  requireTool(permission !== 'read-only', '只读模式不允许运行脚本')
  const manifest = snapshot(project, 'package.json')
  requireTool(manifest, '请在含有 package.json 的项目目录运行脚本')
  const script = scriptOf(manifest.text, name)
  const runtime = findNode(project.root)
  requireTool(runtime, '没有找到 Node.js，请检查本机安装和 PATH')
  const { node } = runtime
  const title = '运行 ' + name + ' 脚本'
  const head = [
    '工作目录 ' + project.root, '程序 ' + shell + ' --noprofile --norc -c', 'Node ' + node,
  ]
  const detailOf = (scope: string) => [script, scope + '限时 120 秒。', ...head].join('\n')
  const readonlyScope = '项目只读，仅临时目录可写，禁止联网。'
  const workspaceScope = '可写项目和临时目录，限制访问 .git 和 .env 等敏感路径。默认仅允许本机 TCP。'
  let mode: 'local' | 'internet' = 'local'
  let temp: string | undefined
  const legacy = permission === undefined
  if (permission === 'full-access') {
    await ask(ctx, title, detailOf('完全访问会以当前账号运行脚本，可读写本机文件并联网。'))
  } else if (permission === 'workspace-write' && ctx.approveScript) {
    const identity = createHash('sha256').update(JSON.stringify([name, script, project.root, node, runtime.version])).digest('hex')
    checkActive(ctx)
    const decision = await ctx.approveScript(name, detailOf(workspaceScope), identity)
    checkActive(ctx)
    requireTool(decision === 'local' || decision === 'internet', '用户未批准本次操作')
    mode = decision
  } else {
    await ask(ctx, title, detailOf(legacy ? readonlyScope : workspaceScope))
  }
  try {
    const runtimeBin = dirname(node)
    const projectBin = join(project.root, 'node_modules/.bin')
    let env: NodeJS.ProcessEnv
    let command: string[] = []
    if (permission === 'full-access') {
      const { env: login } = loginShell()
      env = {
        ...login,
        PATH: [runtimeBin, projectBin, login.PATH].filter(Boolean).join(delimiter),
        CI: '1',
        NO_COLOR: '1',
        NODE_V8_COVERAGE: '',
      }
    } else {
      temp = await mkdtemp(join(await realpath(tmpdir()), 'best-command-'))
      env = {
        PATH: [runtimeBin, projectBin, '/usr/bin', '/bin'].join(delimiter),
        HOME: temp, TMPDIR: temp, LANG: 'en_US.UTF-8', CI: '1', NO_COLOR: '1',
        __CF_USER_TEXT_ENCODING: '0x0:0:0', NODE_V8_COVERAGE: '',
      }
      const rules = scriptSandboxRules(legacy ? 'none' : mode)
      const paths = { ROOT: project.root, TEMP: temp, NODE: node }
      const pkg = legacy ? undefined : await preparePackageManagers(node, temp, manifest.text).catch(() => undefined)
      command = [sandbox, ...sandboxArgs({ ...paths, ...pkg?.paths }, pkg?.rules ? rules + '\n' + pkg.rules : rules)]
      env = { ...env, ...pkg?.env }
    }
    const argv = [...command, shell, '--noprofile', '--norc', '-c', script]
    // Execute the approved script bytes. Never ask a package manager to reread
    // the manifest, resolve lifecycle hooks or append model-supplied arguments.
    checkActive(ctx)
    const approved = findNode(project.root)
    requireTool(approved?.node === node && approved.version === runtime.version, 'Node 程序已变化，请重新确认')
    requireTool(snapshot(project, 'package.json')?.version === manifest.version, conflict)
    const child = spawn(argv[0], argv.slice(1), {
      shell: false, detached: true, cwd: project.root, stdio: ['ignore', 'pipe', 'pipe'],
      env,
    })
    const pid = child.pid
    let error: string | undefined
    let truncated = false
    let draining: NodeJS.Timeout | undefined
    let output = ''
    function killGroup() {
      if (!pid) return
      try {
        process.kill(-pid, 'SIGKILL')
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ESRCH') error = '无法确认进程组已停止'
      }
    }
    function stop(reason: string) {
      error ??= reason
      killGroup()
    }
    const cancel = () => stop('已停止命令')
    const failed = () => stop('命令启动或输出失败')
    const timeout = setTimeout(() => stop('命令执行超时'), 120_000)
    const monitor = setInterval(() => {
      try {
        project.current()
      } catch {
        stop('项目目录已更改，已停止命令')
      }
    }, 500)
    ctx.signal.addEventListener('abort', cancel, { once: true })
    child.once('error', failed)
    child.once('exit', () => {
      killGroup()
      // A child may leave a pipe open after the group leader has exited.
      // Never wait indefinitely or report success with unconfirmed cleanup.
      draining = setTimeout(() => {
        error = '命令退出后仍有输出通道未关闭，请检查后台进程'
        child.stdout.destroy()
        child.stderr.destroy()
      }, 1500)
    })
    for (const stream of [child.stdout, child.stderr]) {
      stream.once('error', failed)
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        if (error || truncated) return
        const clean = stripVTControlCharacters(chunk).replace(/[\p{Cf}]/gu, '')
        const part = clean.slice(0, 8192 - output.length)
        truncated = clean.length > part.length
        const event = part + (truncated ? '\n（命令输出已截断）' : '')
        output += event
        try {
          if (event) ctx.output(event)
        } catch {
          failed()
        }
      })
    }
    const code = await new Promise<number | null>(resolve => child.once('close', resolve))
    clearTimeout(draining)
    clearInterval(monitor)
    clearTimeout(timeout)
    ctx.signal.removeEventListener('abort', cancel)
    if (pid) await confirmExit(pid)
    if (error) throw new ToolError(error)
    checkActive(ctx)
    project.current()
    const result = code === null ? '命令被异常终止' : name + ' 退出码 ' + code
    ctx.output(result)
    requireTool(code === 0, result)
    return output + '\n' + result
  } finally {
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 2 })
  }
}

async function confirmExit(pid: number) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      process.kill(-pid, 0)
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ESRCH') return
      break
    }
    await delay(50)
  }
  throw new ToolError('无法确认进程组已停止，请核对实际结果')
}
