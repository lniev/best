import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import type { BrowserProfile } from '@best/contracts'

const profileSchema = z.strictObject({
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().min(1).max(40),
  createdAt: z.int().nonnegative(),
})
const documentSchema = z.strictObject({
  version: z.literal(1),
  activeProfileId: z.string().min(1).max(64),
  profiles: z.array(profileSchema).min(1).max(12),
})

export const DEFAULT_BROWSER_PROFILE_ID = 'default'

function cleanName(value: string) {
  const name = value.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!name || name.length > 40) throw new Error('配置名称需为 1 至 40 个字符。')
  return name
}

function initial(now = Date.now()): z.infer<typeof documentSchema> {
  return {
    version: 1,
    activeProfileId: DEFAULT_BROWSER_PROFILE_ID,
    profiles: [{ id: DEFAULT_BROWSER_PROFILE_ID, name: '主配置', createdAt: now }],
  }
}

export function createBrowserProfileStore(file: string) {
  let document = initial()
  try {
    if (existsSync(file)) {
      const parsed = documentSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      if (parsed.success && parsed.data.profiles.some((item) => item.id === DEFAULT_BROWSER_PROFILE_ID)) {
        document = parsed.data
        if (!document.profiles.some((item) => item.id === document.activeProfileId)) {
          document.activeProfileId = DEFAULT_BROWSER_PROFILE_ID
        }
      }
    }
  } catch {
    document = initial()
  }

  function save(next: typeof document) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const temporary = join(dirname(file), `.browser-profiles-${process.pid}-${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, JSON.stringify(next), { encoding: 'utf8', mode: 0o600 })
      renameSync(temporary, file)
    } catch (error) {
      try { unlinkSync(temporary) } catch { /* Preserve the original write failure. */ }
      throw error
    }
    document = next
    try { chmodSync(file, 0o600) } catch { /* permissions are best-effort on Windows */ }
  }

  function assertRemovable(id: string) {
    const found = document.profiles.find((item) => item.id === id)
    if (!found) throw new Error('未找到该浏览器配置。')
    if (id === DEFAULT_BROWSER_PROFILE_ID) throw new Error('主配置不能删除。')
    if (id === document.activeProfileId) throw new Error('当前配置不能删除，请先切换到其他配置。')
    return { ...found }
  }

  const snapshot = (): BrowserProfile[] => document.profiles.map((item) => ({ ...item }))

  return {
    list: snapshot,
    activeId: () => document.activeProfileId,
    active: () => document.profiles.find((item) => item.id === document.activeProfileId)!,
    create(name: string) {
      if (document.profiles.length >= 12) throw new Error('最多创建 12 个浏览器配置。')
      const nextName = cleanName(name)
      if (document.profiles.some((item) => item.name.toLocaleLowerCase() === nextName.toLocaleLowerCase())) {
        throw new Error('已存在同名浏览器配置。')
      }
      const profile = { id: randomUUID(), name: nextName, createdAt: Date.now() }
      save({ ...document, profiles: [...document.profiles, profile] })
      return snapshot()
    },
    switch(id: string) {
      if (!document.profiles.some((item) => item.id === id)) throw new Error('未找到该浏览器配置。')
      save({ ...document, activeProfileId: id })
      return snapshot()
    },
    assertRemovable,
    remove(id: string) {
      const removed = assertRemovable(id)
      save({ ...document, profiles: document.profiles.filter((item) => item.id !== id) })
      return { profiles: snapshot(), removed }
    },
  }
}
