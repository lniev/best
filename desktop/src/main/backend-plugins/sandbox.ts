import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import type { BackendPermission } from '@best/contracts'
import { AgentError } from '../agent/errors'
import { findNode, sandbox, sandboxArgs } from '../terminal/sandbox'

const pythonFramework = '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework'
const cltRoot = '/Library/Developer/CommandLineTools'

const sensitive = String.raw`(require-all (subpath (param "PROJECT"))
  (regex #"/(\.git|\.ssh|\.aws|\.gnupg|\.config|\.npmrc|\.netrc|\.env[^/]*|credentials?[^/]*|secrets?[^/]*|token[^/]*|id_(rsa|ecdsa|ed25519|dsa)|[^/]*\.(pem|key|p12|pfx|jks|kdbx))(/|$)"))`

function fail(message: string): never {
  throw new AgentError(message)
}

function hasControl(path: string): boolean {
  return /[:\p{Cc}\p{Cf}]/u.test(path)
}

function trusted(path: string): string {
  if (!isAbsolute(path) || hasControl(path)) fail('插件运行时路径无效')
  const real = realpathSync.native(path)
  if (real !== path) fail('插件运行时路径必须是真实路径')
  return real
}

function findPython(): string {
  const candidate = '/Library/Developer/CommandLineTools/usr/bin/python3'
  if (!existsSync(candidate)) fail('未找到受信的系统 Python 3 运行时')
  let real: string
  try {
    real = realpathSync.native(candidate)
  } catch {
    return fail('未找到受信的系统 Python 3 运行时')
  }
  const versions = pythonFramework + '/Versions/'
  if (!real.startsWith(versions)) fail('Python 运行时路径不受支持')
  const match = /^3\.(\d+)\/bin\/python3\.\1$/.exec(real.slice(versions.length))
  if (!match) fail('Python 运行时路径不受支持')
  const version = '3.' + match[1]
  const app = versions + version + '/Resources/Python.app/Contents/MacOS/Python'
  if (!existsSync(app)) fail('未找到受信的系统 Python 3 运行时')
  let binary: string
  try {
    binary = realpathSync.native(app)
  } catch {
    return fail('未找到受信的系统 Python 3 运行时')
  }
  if (binary !== app) fail('Python 运行时路径不受支持')
  if (!binary.startsWith(versions)) fail('Python 运行时路径不受支持')
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(binary)
  } catch {
    return fail('未找到受信的系统 Python 3 运行时')
  }
  if (!stat.isFile()) fail('Python 运行时路径不受支持')
  try {
    accessSync(binary, constants.X_OK)
  } catch {
    return fail('Python 运行时路径不受支持')
  }
  return binary
}

function runtimeRules(runtime: 'node' | 'python'): string[] {
  const rules = [
    '(deny process-fork)',
    '(deny process-exec)',
    '(allow file-read* file-map-executable (subpath (param "STAGE")))',
  ]
  if (runtime === 'node') {
    rules.push(
      '(allow process-exec (literal (param "NODE")))',
      '(allow file-read* file-map-executable (literal (param "NODE")))',
    )
  } else {
    rules.push(
      '(allow process-exec (literal (param "PYTHON")))',
      '(allow file-read* file-map-executable (literal (param "PYTHON")))',
      '(allow file-read* file-map-executable (subpath (param "PYTHON_STDLIB")))',
    )
  }
  return rules
}

function permissionRules(permissions: readonly BackendPermission[]): string[] {
  const rules: string[] = []
  if (permissions.includes('project.read')) {
    rules.push('(allow file-read* (subpath (param "PROJECT")))')
  }
  if (permissions.includes('project.write')) {
    rules.push(
      '(allow file-write* (subpath (param "PROJECT")))',
      '(deny file-write* (literal (param "PROJECT")))',
    )
  }
  if (permissions.includes('network')) {
    rules.push(
      '(allow network-outbound (remote tcp))',
      '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
      '(allow file-read* (literal "/etc/hosts") (literal "/private/etc/hosts"))',
    )
  }
  rules.push('(deny file-read* file-map-executable file-write* ' + sensitive + ')')
  return rules
}

function stageEnv(
  stage: string,
  project: string,
  permissions: readonly BackendPermission[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: stage, TMPDIR: stage, LANG: 'en_US.UTF-8', PATH: '/usr/bin:/bin' }
  if (permissions.includes('project.read') || permissions.includes('project.write'))
    env.BEST_PROJECT_ROOT = project
  return env
}

function assertStage(stage: string): void {
  if (!isAbsolute(stage) || hasControl(stage)) fail('插件临时目录无效')
  const real = realpathSync.native(stage)
  if (real !== stage) fail('插件临时目录必须是真实路径')
  if (!statSync(stage).isDirectory()) fail('插件临时目录无效')
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root + '/')
}

function assertProject(project: string, stage: string): void {
  if (!isAbsolute(project) || hasControl(project)) fail('项目路径无效')
  const real = realpathSync.native(project)
  if (real !== project) fail('项目路径必须是真实路径')
  if (project === '/') fail('项目路径无效')
  const home = realpathSync.native(homedir())
  if (isWithin(home, project)) fail('项目路径不能是用户目录的上级')
  if (isWithin(project, stage) || isWithin(stage, project)) fail('项目路径与临时目录不能重叠')
  if (isWithin(project, '/usr/lib') || isWithin(project, '/System/Library') || isWithin(project, cltRoot)) {
    fail('项目路径不能位于系统目录')
  }
}

export const backendSupported: boolean = process.platform === 'darwin' && existsSync(sandbox)

export function backendLaunch(
  runtime: 'node' | 'python',
  project: string,
  stage: string,
  permissions: readonly BackendPermission[],
): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
  if (!backendSupported) fail('当前平台不支持本机插件沙箱')
  assertStage(stage)
  assertProject(project, stage)
  const paths: Record<string, string> = { ROOT: stage, STAGE: stage, PROJECT: project }
  let command: string
  let entry: string[]
  if (runtime === 'node') {
    const found = findNode(project)
    if (!found) fail('未找到可用的 Node 运行时')
    const node = trusted(found.node)
    paths.NODE = node
    command = node
    entry = ['--no-addons', '--no-warnings', '--max-old-space-size=128', 'runner.cjs']
  } else if (runtime === 'python') {
    const python = findPython()
    paths.PYTHON = python
    paths.PYTHON_STDLIB = pythonFramework
    command = python
    entry = ['-I', '-S', '-B', 'runner.py']
  } else {
    return fail('不支持的插件运行时')
  }
  const rules = [...runtimeRules(runtime), ...permissionRules(permissions)].join('\n')
  const args = [...sandboxArgs(paths, rules), command, ...entry]
  return { command: sandbox, args, env: stageEnv(stage, project, permissions) }
}
