import { randomUUID } from 'node:crypto'
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { safeStorage } from 'electron'
import { z } from 'zod'
import type { BrowserSavedPassword } from '@best/contracts'

const recordSchema = z.strictObject({
  id: z.uuid(),
  origin: z.string().min(1).max(2048),
  username: z.string().max(1024),
  password: z.string().min(1).max(2048),
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
})
const fileSchema = z.strictObject({ version: z.literal(1), sealed: z.string().min(1) })
type PasswordRecord = z.infer<typeof recordSchema>

function publicEntry(record: PasswordRecord): BrowserSavedPassword {
  return {
    id: record.id,
    origin: record.origin,
    username: record.username,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

export function createBrowserPasswordVault(options: { file: string; now?: () => number }) {
  const { file } = options
  const now = options.now ?? (() => Date.now())
  let records: PasswordRecord[] = []
  let loadFailed = false

  function available() {
    try {
      return safeStorage.isEncryptionAvailable() === true
    } catch {
      return false
    }
  }

  try {
    if (existsSync(file)) {
      const document = fileSchema.parse(JSON.parse(readFileSync(file, 'utf8')))
      const parsed = JSON.parse(safeStorage.decryptString(Buffer.from(document.sealed, 'base64')))
      records = z.array(recordSchema).max(2000).parse(parsed)
    }
  } catch {
    loadFailed = existsSync(file)
    records = []
  }

  function save() {
    if (!available()) throw new Error('系统安全存储不可用，无法保存密码。')
    if (loadFailed) throw new Error('现有密码库无法解密，已停止写入以避免覆盖。')
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const sealed = safeStorage.encryptString(JSON.stringify(records)).toString('base64')
    const temporary = join(dirname(file), `.browser-passwords-${process.pid}-${randomUUID()}.tmp`)
    writeFileSync(temporary, JSON.stringify({ version: 1, sealed }), { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
    try { chmodSync(file, 0o600) } catch { /* best-effort on Windows */ }
  }

  function snapshot(): BrowserSavedPassword[] {
    return records
      .map(publicEntry)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  return {
    list: snapshot,
    import(entries: Array<{ origin: string; username: string; password: string }>) {
      if (entries.length === 0) return { added: 0, updated: 0 }
      if (!available()) throw new Error('系统安全存储不可用，无法保存密码。')
      if (loadFailed) throw new Error('现有密码库无法解密，已停止写入以避免覆盖。')
      let added = 0
      let updated = 0
      for (const entry of entries) {
        const id = records.find((item) => item.origin === entry.origin && item.username === entry.username)
        if (id) {
          id.password = entry.password
          id.updatedAt = now()
          updated += 1
        } else {
          if (records.length >= 2000) break
          const at = now()
          records.push({ id: randomUUID(), ...entry, createdAt: at, updatedAt: at })
          added += 1
        }
      }
      save()
      return { added, updated }
    },
    reveal(id: string): string | null {
      return records.find((item) => item.id === id)?.password ?? null
    },
    remove(id: string) {
      const before = records.length
      records = records.filter((item) => item.id !== id)
      if (records.length === before) return false
      save()
      return true
    },
    clear() {
      records = []
      loadFailed = false
      if (!available()) throw new Error('系统安全存储不可用，无法清除密码库。')
      save()
    },
  }
}
