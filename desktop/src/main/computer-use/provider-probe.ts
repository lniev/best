import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, lstat, mkdtemp, realpath, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app } from 'electron'
import { z } from 'zod'

const PACKAGE_NAME = '@deepseek-ai/dsh-cua-mcp'
const APP_BUNDLE = 'DSH Computer Use.app'
const HELPER = 'dsh-cua-native'
const CODESIGN_RULE =
  'anchor apple generic and identifier "com.deepseek.harness.computer-use" and certificate leaf[subject.OU] = "NAN929V4UM"'
const errors = {
  platform: '仅支持 macOS（Apple 芯片或 Intel 架构）。',
  runtime: '内置 Computer Use 执行器校验失败。',
  probe: '本地 Computer Use 预检失败。',
}

async function checkedFile(path: string, executable = false, dirOnly = false): Promise<boolean> {
  try {
    if ((await realpath(path).catch(() => '')) !== path) return false
    if (dirOnly) return (await lstat(path)).isDirectory()
    if (!(await lstat(path)).isFile()) return false
    if (executable) await access(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function checkedRead(path: string): Promise<string> {
  if (!(await checkedFile(path))) throw new Error()
  const size = (await lstat(path)).size
  if (size < 1 || size > 65536) throw new Error()
  return readFile(path, 'utf8')
}

const schema = z.object({
  id: z.literal('preflight'),
  result: z.object({
    permissions: z.object({ accessibility: z.boolean(), screenRecording: z.boolean() }),
    sessionLocked: z.boolean(),
  }),
})

export async function verifyBundledRuntime(): Promise<{ entry: string; helper: string; version: string }> {
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) throw new Error(errors.platform)
  const root = app.isPackaged
    ? join(process.resourcesPath, 'computer-use')
    : join(__dirname, '../../native/computer-use/dist/runtime')
  try {
    if (!(await checkedFile(root, false, true))) throw new Error()
    const entry = join(root, 'main.mjs')
    const bundle = join(root, APP_BUNDLE)
    const helper = join(bundle, 'Contents', 'MacOS', HELPER)
    if (!(await checkedFile(entry))) throw new Error()
    if (!(await checkedFile(process.execPath, true))) throw new Error()
    if (!(await checkedFile(helper, true))) throw new Error()
    const manifest = await checkedRead(join(root, 'node_modules', PACKAGE_NAME, 'package.json'))
    const parsed = z
      .object({
        name: z.literal(PACKAGE_NAME),
        version: z
          .string()
          .min(1)
          .max(80)
          .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/),
      })
      .parse(JSON.parse(manifest))
    const run = promisify(execFile)
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R=' + CODESIGN_RULE, bundle], {
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin' },
    })
    return { entry, helper, version: parsed.version }
  } catch {
    throw new Error(errors.runtime)
  }
}

export async function probeComputerUse(): Promise<{
  installed: boolean
  accessibility: boolean
  screenRecording: boolean
  locked: boolean
  version?: string
  error?: string
}> {
  const denied = { installed: false, accessibility: false, screenRecording: false, locked: false }
  let message = errors.probe
  let home: string | undefined
  try {
    const { helper, version } = await verifyBundledRuntime()
    home = await mkdtemp(join(await realpath(tmpdir()), 'best-cua-probe-'))
    const run = promisify(execFile)
    const job = run(helper, [], {
      timeout: 5000,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: home, TMPDIR: home },
    })
    job.child.stdin
      ?.on('error', () => {})
      .end(JSON.stringify({ id: 'preflight', method: 'getCapabilities', params: {} }) + '\n')
    const { stdout } = await job
    const { result } = schema.parse(JSON.parse(stdout))
    return {
      installed: true,
      accessibility: result.permissions.accessibility,
      screenRecording: result.permissions.screenRecording,
      locked: result.sessionLocked,
      version,
    }
  } catch (e) {
    if (e instanceof Error && Object.values(errors).includes(e.message)) message = e.message
    return { ...denied, error: message }
  } finally {
    if (home) await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}
