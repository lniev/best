import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { AgentError, ensure } from '../../agent/errors'
import type { Listener } from './discovery'

export type Row = { id: string; name: string; port: number; cwd: string; command: string; rootId: string; cwdId: string; firstOriginal?: Listener }
type Store = { path: string; base: string; dirId: string; fileId: string }
const MAX = 2 * 1024 * 1024
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const NONBLOCK = constants.O_NONBLOCK ?? 0
const CTRL = /[\p{Cc}\p{Cf}]/u
const abs = (p: string) => p.length > 0 && p.startsWith('/') && p.length <= 4096 && !CTRL.test(p)
const uid = () => {
  const u = process.getuid?.()
  ensure(u !== undefined, '无法确定当前用户')
  return u
}
const code = (e: unknown) => (e as NodeJS.ErrnoException | undefined)?.code
function verified(path: string, priv: boolean): string {
  let s
  try { s = lstatSync(path, { bigint: true }) } catch { throw new AgentError('目录不存在或无法访问') }
  ensure(s.isDirectory() && !s.isSymbolicLink() && Number(s.uid) === uid(), '目录无效或归属不符')
  if (priv) ensure((Number(s.mode) & 0o777) === 0o700, '目录权限必须为0700')
  return `${s.dev}:${s.ino}:${s.birthtimeNs}`
}
function verifiedStore(s: Store): void {
  ensure(verified(s.base, true) === s.dirId && verified(s.path, true) === s.fileId, '存储目录身份发生变化')
}
export function directoryId(dir: string): string {
  ensure(abs(dir), '目录路径无效')
  return verified(resolve(dir), false)
}
const Link = z.strictObject({
  pid: z.number().int().min(2), uid: z.number().int(), pgid: z.number().int().positive(),
  start: z.string().min(1), cwd: z.string().max(4096).refine(abs), name: z.string().min(1).max(256), port: z.number().int().min(1).max(65535),
})
const RowS = z.strictObject({
  id: z.uuidv4(), name: z.string().max(256), port: z.number().int().min(1).max(65535),
  cwd: z.string().max(4096).refine(abs), command: z.string().min(1).max(4096).refine((c) => c.trim().length > 0 && !CTRL.test(c)),
  rootId: z.string().min(1), cwdId: z.string().min(1), firstOriginal: Link.optional(),
}).superRefine((r, ctx) => {
  const o = r.firstOriginal
  if (o !== undefined && (o.uid !== uid() || o.port !== r.port || o.cwd !== r.cwd)) ctx.addIssue({ code: 'custom', message: 'firstOriginal 与记录不匹配' })
})
const FileS = z.strictObject({ version: z.literal(1), projectId: z.string().min(1), rows: z.array(RowS) })
function parseRows(projectId: string, value: unknown): Row[] {
  const parsed = FileS.safeParse(value)
  ensure(parsed.success && parsed.data.projectId === projectId, '服务记录校验失败')
  const ports = new Set<number>(), ids = new Set<string>()
  for (const r of parsed.data.rows) {
    ensure(!ports.has(r.port) && !ids.has(r.id), '服务记录存在重复端口或标识')
    ports.add(r.port)
    ids.add(r.id)
  }
  return parsed.data.rows
}
function store(directory: string): Store {
  ensure(abs(directory), '目录路径无效')
  const base = resolve(directory)
  const dirId = verified(base, true)
  const path = join(base, 'dev-services')
  try { mkdirSync(path, { mode: 0o700 }) } catch (e) { ensure(code(e) === 'EEXIST', '无法创建存储目录') }
  const fileId = verified(path, true)
  return { path, base, dirId, fileId }
}
export function registry(directory: string) {
  const s = store(directory)
  const pathOf = (projectId: string) => join(s.path, `${createHash('sha256').update(projectId).digest('hex')}.json`)
  const unlink = (s: Store, p: string, msg: string) => {
    verifiedStore(s)
    try { unlinkSync(p) } catch (e) { ensure(code(e) === 'ENOENT', msg) }
  }
  return {
    read(projectId: string): Row[] {
      ensure(projectId.length > 0, '项目标识无效')
      verifiedStore(s)
      let fd = -1
      try { fd = openSync(pathOf(projectId), constants.O_RDONLY | NOFOLLOW | NONBLOCK) } catch (e) { ensure(code(e) === 'ENOENT', '读取服务记录失败') }
      if (fd < 0) { verifiedStore(s); return [] }
      try {
        const st = fstatSync(fd, { bigint: true })
        ensure(st.isFile() && Number(st.uid) === uid() && st.nlink === 1n && (Number(st.mode) & 0o777) === 0o600 && Number(st.size) <= MAX, '服务记录文件不安全')
        let data: unknown
        try { data = JSON.parse(readFileSync(fd, 'utf8')) } catch { throw new AgentError('服务记录已损坏') }
        const rows = parseRows(projectId, data)
        verifiedStore(s)
        return rows
      } finally { closeSync(fd) }
    },
    save(projectId: string, rows: Row[]): void {
      ensure(projectId.length > 0, '项目标识无效')
      verifiedStore(s)
      const json = rows.length === 0 ? '' : JSON.stringify({ version: 1, projectId, rows: parseRows(projectId, { version: 1, projectId, rows }) })
      ensure(Buffer.byteLength(json) <= MAX, '服务记录过大')
      const path = pathOf(projectId)
      let tmp = ''
      let fd = -1
      try {
        if (json === '') return unlink(s, path, '删除服务记录失败')
        verifiedStore(s)
        tmp = join(s.path, `.tmp-${randomUUID()}`)
        fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
        writeFileSync(fd, json)
        fsyncSync(fd)
        closeSync(fd); fd = -1
        verifiedStore(s)
        renameSync(tmp, path)
      } catch {
        if (fd >= 0) closeSync(fd)
        if (tmp !== '') { try { unlink(s, tmp, '') } catch { /* 清理临时文件失败 */ } }
        throw new AgentError('保存服务记录失败')
      }
    },
  }
}
