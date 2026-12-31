import { closeSync, constants, lstatSync, openSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import type { CodexThreadState } from '@best/contracts'

// Codex rollout/src/writer_lock.rs uses an exclusive OS lock. Empty files
// may remain after a crash or a competing cleanup. Never delete or create one.
const threadId = z.uuid()
const darwinSharedLock = 0x10 // O_SHLOCK in Darwin <sys/fcntl.h>

function darwinState(file: string): CodexThreadState {
  let fd: number | undefined
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | darwinSharedLock)
    return 'available'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EAGAIN' || code === 'EWOULDBLOCK') return 'busy'
    return code === 'ENOENT' ? 'available' : 'unknown'
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

// Linux /proc/locks identifies a holder by device (hex major:minor) and
// inode (decimal). Do not count queued waiters or other files with the same inode.
export function linuxWriterHeld(locks: string, device: bigint, inode: bigint) {
  const major = ((device >> 8n) & 0xfffn) | ((device >> 32n) & ~0xfffn)
  const minor = (device & 0xffn) | ((device >> 12n) & ~0xffn)
  for (const match of locks.matchAll(/^\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\S+\s+([\da-f]+):([\da-f]+):(\d+)\s/gim)) {
    if (match[3] === String(inode) && BigInt('0x' + match[1]) === major && BigInt('0x' + match[2]) === minor)
      return true
  }
  return false
}

export function probeCodexWriter(home: string, nativeId: string): CodexThreadState {
  if (!isAbsolute(home) || !threadId.safeParse(nativeId).success) return 'unknown'
  const directory = join(home, 'thread-writer-locks')
  const path = join(directory, nativeId.toLowerCase() + '.lock')
  try {
    const parent = lstatSync(directory, { throwIfNoEntry: false })
    if (!parent) return 'available'
    if (!parent.isDirectory()) return 'unknown'
    const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!info) return 'available'
    if (!info.isFile()) return 'unknown'
    if (process.platform === 'darwin') return darwinState(path)
    if (process.platform === 'linux')
      return linuxWriterHeld(readFileSync('/proc/locks', 'utf8'), info.dev, info.ino) ? 'busy' : 'available'
  } catch {
    // Unsupported or unreadable is not proof of an active writer.
  }
  return 'unknown'
}
