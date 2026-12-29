import type { BigIntStats } from 'node:fs'
import { constants } from 'node:fs'
import { open, lstat, realpath, type FileHandle } from 'node:fs/promises'
import { join, basename } from 'node:path'
import { createHash } from 'node:crypto'
import { parseInstalledSkill } from '@best/contracts/skill-package'

const MAX_SIZE = 262144n

function isValidEntry(entry: BigIntStats): boolean {
  return (
    entry.isFile() &&
    entry.nlink === 1n &&
    (typeof process.geteuid !== 'function' || entry.uid === BigInt(process.geteuid()) || entry.uid === 0n) &&
    (entry.mode & 0o022n) === 0n &&
    entry.size <= MAX_SIZE
  )
}

function sameEntry(a: BigIntStats, b: BigIntStats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  )
}

export async function readSkillFile(directory: string) {
  let handle: FileHandle | undefined
  try {
    if ((await realpath(directory)) !== directory) {
      return undefined
    }
    const path = join(directory, 'SKILL.md')
    const before = await lstat(path, { bigint: true })
    if (!isValidEntry(before)) {
      return undefined
    }
    const flags =
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW)
    handle = await open(path, flags)
    const opened = await handle.stat({ bigint: true })
    const after = await lstat(path, { bigint: true })
    if (!isValidEntry(opened) || !sameEntry(before, opened) || !sameEntry(opened, after)) {
      return undefined
    }
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead }: { bytesRead: number } = await handle.read(
        buffer,
        offset,
        buffer.length - offset,
        offset,
      )
      if (bytesRead === 0) {
        break
      }
      offset += bytesRead
    }
    if (BigInt(offset) !== before.size) {
      return undefined
    }
    const finalStat = await handle.stat({ bigint: true })
    const finalPath = await lstat(path, { bigint: true })
    if (
      !isValidEntry(finalStat) ||
      !isValidEntry(finalPath) ||
      !sameEntry(before, finalStat) ||
      !sameEntry(before, finalPath) ||
      (await realpath(directory)) !== directory
    ) {
      return undefined
    }
    const bytes = buffer.subarray(0, offset)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const parsed = parseInstalledSkill(text, basename(directory))
    if (!parsed || typeof parsed !== 'object') {
      return undefined
    }
    return {
      ...parsed,
      revision: createHash('sha256').update(bytes).digest('hex'),
    }
  } catch {
    return undefined
  } finally {
    await handle?.close().catch(() => {})
  }
}
