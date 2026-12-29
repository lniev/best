import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { McpClientError, type StdioTransport } from '@best/mcp-client'
import { prepare } from './enrollment'
import {
  fail, LocalMcpDisabledError, type LocalEnrollmentMain, type LocalLease, type LocalMain, type LocalProfile,
} from './policy'
import { createStdioTransport } from './stdio'

// No fork, networking, file writes, user files or other executables. Only
// inherited pipes, its own image and the loader's exact root lookup are allowed.
const policy = `(version 1)
(deny default)
(allow process-exec (literal (param "TOOL")))
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable (literal (param "TOOL")))`

// Copy the exact checked bytes, not a path which can be replaced during
// confirmation. Only a single-architecture 64-bit native executable is valid.
async function stage(resources: string, profile: LocalProfile, binary: string) {
  if (!isAbsolute(resources) || await realpath(resources) !== resources) fail()
  const file = await open(join(resources, profile.binary), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size < 32 || stat.size > 32 * 1024 * 1024 ||
      (stat.mode & 0o6022) || !(stat.mode & 0o100)) fail()
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) fail()
      offset += bytesRead
    }
    if (bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(12) !== 2 ||
      bytes.readUInt32LE(4) !== (process.arch === 'arm64' ? 0x100000c : 0x1000007) ||
      createHash('sha256').update(bytes).digest('hex') !== profile.sha256) fail()
    await writeFile(binary, bytes, { flag: 'wx', mode: 0o500 })
  } finally {
    await file.close()
  }
}

// The native confirmation gate is part of the launcher. No exported entry
// accepts an arbitrary executable, transport or replacement spawn function.
export async function launch(
  main: LocalMain | LocalEnrollmentMain, lease: LocalLease, signal: AbortSignal,
  check: () => void, disconnected: () => void,
) {
  const resources = main.resources
  const prepared = await prepare(main, lease, signal, check)
  check()
  const transport = await openStdio(resources, prepared.profile, check, disconnected)
  if (signal.aborted) {
    await transport.close()
    fail('cancelled')
  }
  return { ...prepared, transport }
}

// Check and spawn synchronously so revocation while staging cannot start a process.
async function openStdio(
  resources: string, profile: LocalProfile, check: () => void, disconnected: () => void,
): Promise<StdioTransport> {
  if (process.platform !== 'darwin' || !['x64', 'arm64'].includes(process.arch)) {
    throw new LocalMcpDisabledError('unsupported-platform')
  }
  const root = await mkdtemp(join(await realpath(tmpdir()), 'best-mcp-'))
  const cwd = join(root, 'work')
  const binary = join(root, 'tool')
  try {
    await mkdir(cwd, { mode: 0o700 })
    await stage(resources, profile, binary).catch(() => { throw new LocalMcpDisabledError('binary-not-trusted') })
    check()
    const child = spawn('/usr/bin/sandbox-exec', [
      '-D', 'TOOL=' + binary, '-p', policy, binary, ...profile.argv,
    ], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
      // Node otherwise propagates NODE_V8_COVERAGE even with an explicit env.
      env: { LANG: 'C', __CF_USER_TEXT_ENCODING: '0x0:0:0', NODE_V8_COVERAGE: '' },
    })
    return createStdioTransport(child, () => rm(root, { recursive: true, force: true, maxRetries: 2 }), disconnected)
  } catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 2 })
    if (error instanceof McpClientError) throw error
    fail('unavailable')
  }
}
