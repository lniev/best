import { randomUUID } from 'node:crypto'
import { constants, fstatSync, linkSync, lstatSync, unlinkSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { directory, identity, localToolsAvailable, noFollowAny } from '../projects/access'
import { AgentError, ensure } from './errors'

const locationChanged = '保存位置已变化，请重新选择'

// Stage the original bytes beside the selected target. Both cloud files and
// generated images create new files only, even if a native dialog offered to
// replace an existing file or another writer won the race after selection.
export async function writeNewFile(path: string, bytes: Buffer, guard: () => void) {
  const dir = dirname(path)
  const temp = join(dir, '.best-save-' + randomUUID())
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
    (localToolsAvailable ? noFollowAny : 0)
  try {
    const parent = directory(dir)
    guard()
    const handle = await open(temp, flags, 0o600)
    let staged: string | undefined
    let cleaned = false
    try {
      staged = identity(fstatSync(handle.fd, { bigint: true }))
      guard()
      ensure(directory(dir) === parent, locationChanged)
      await handle.writeFile(bytes)
      await handle.sync()
      // Keep the ownership checks and exclusive publication synchronous.
      guard()
      ensure(directory(dir) === parent, locationChanged)
      const ready = lstatSync(temp, { bigint: true })
      ensure(
        ready.isFile() && ready.nlink === 1n && identity(ready) === staged &&
          ready.size === BigInt(bytes.length),
        '目标文件写入不完整',
      )
      try {
        linkSync(temp, path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new AgentError('目标文件已存在或不能是链接，请选择其他文件名')
        throw new AgentError('无法创建目标文件，请检查保存位置权限')
      }
      ensure(directory(dir) === parent && identity(lstatSync(temp, { bigint: true })) === staged, locationChanged)
      unlinkSync(temp)
      cleaned = true
      const saved = lstatSync(path, { bigint: true })
      ensure(identity(saved) === staged && saved.nlink === 1n && saved.size === ready.size, locationChanged)
      return { parent, saved }
    } finally {
      try {
        if (!cleaned && staged && directory(dir) === parent &&
          identity(lstatSync(temp, { bigint: true })) === staged) unlinkSync(temp)
      } finally {
        await handle.close().catch(() => {})
      }
    }
  } catch (error) {
    if (error instanceof AgentError) throw error
    throw new AgentError('无法完成文件保存，请检查保存位置权限或磁盘空间')
  }
}
