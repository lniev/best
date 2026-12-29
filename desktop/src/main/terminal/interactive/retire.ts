import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { IPty } from 'node-pty'

// Adapted from Orca src/main/pty/process-retirement/posix-pty-process-{table,groups}.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, desktop/third-party/orca-LICENSE.txt.
async function rows(flag: '-p' | '-t', value: string) {
  const { stdout } = await promisify(execFile)('/bin/ps', [flag, value, '-o', 'pid=,pgid=,tty='], {
    env: { LC_ALL: 'C' },
    timeout: 1000,
    maxBuffer: 1024 * 1024,
  })
  return stdout.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line)
    if (!match || Number(match[1]) < 1 || Number(match[2]) < 2) return []
    return [{ pid: Number(match[1]), pgid: Number(match[2]), tty: match[3] }]
  })
}

// Interactive jobs have their own process groups. Confirm our shell still
// owns this controlling terminal before signalling its groups, shell last.
export async function terminate(pty: IPty, ownsRoot: () => boolean) {
  const pid = pty.pid
  try {
    const root = (await rows('-p', String(pid))).find((row) => row.pid === pid)
    if (!root || root.pgid !== pid || !/^ttys\d+$/.test(root.tty) || !ownsRoot()) return
    const members = (await rows('-t', root.tty)).filter((row) => row.tty === root.tty)
    if (
      !ownsRoot() ||
      !members.some((row) => row.pid === pid && row.pgid === pid) ||
      members.some((row) => row.pid === process.pid)
    )
      return
    const groups = new Set(members.map((row) => row.pgid))
    groups.delete(pid)
    for (const group of groups) {
      try {
        process.kill(-group, 'SIGKILL')
      } catch {
        /* job exited during shutdown */
      }
    }
    process.kill(-pid, 'SIGKILL')
  } catch {
    // A constrained host may deny access to ps. The PTY still owns its shell.
  } finally {
    if (ownsRoot()) pty.kill('SIGKILL')
  }
}
