// 本地扩展快照、摘要校验与私有目录边界。参考 Orca MIT（desktop/third-party/orca-LICENSE.txt）。
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { readBrowserExtensionManifest } from './manifest'
export type SnapshotDigest = Record<string, string>
export type ExtensionManifestInfo = { name: string; version: string; permissions: string[]; popupPath: string | null; key?: string }
export const MAX_PERMISSIONS = 200
export const MAX_PERMISSION_LENGTH = 2048
export const MAX_PERMISSIONS_DISPLAY = 8000
const MAX_FILES = 4000
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONTROL = /[\p{Cc}\p{Cf}\p{Cs}]/gu
export class ExtensionError extends Error {
  readonly code = 'EXTENSION_ERROR'
  readonly errorCode = 'EXTENSION_ERROR'
  constructor(message: string) { super(message); this.name = 'ExtensionError' }
}
export function cleanText(value: string, max: number): string { return value.replace(CONTROL, '').slice(0, max) }
export function privateDirectory(root: string, name: string): string {
  if (!UUID_NAME.test(name)) throw new ExtensionError('扩展目录名无效')
  const base = resolve(root)
  const target = resolve(base, name)
  const rel = relative(base, target)
  if (!rel || rel !== name || isAbsolute(rel)) throw new ExtensionError('扩展目录越界')
  return target
}
export async function removePrivateDirectory(root: string, name: string): Promise<void> {
  await rm(privateDirectory(root, name), { recursive: true, force: true })
}
export function extensionIdFromKey(key: string): string {
  const text = key.replace(/\s+/g, '')
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new ExtensionError('扩展公钥无效')
  const bytes = Buffer.from(text, 'base64')
  if (!bytes.length) throw new ExtensionError('扩展公钥无效')
  const hex = createHash('sha256').update(bytes).digest('hex').slice(0, 32)
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('')
}
async function collect(source: string, prefix: string, digest: SnapshotDigest, state: { files: number; total: number }, target?: string): Promise<void> {
  const dir = prefix ? join(source, prefix) : source
  const entries = await readdir(dir, { withFileTypes: true })
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const path = join(source, rel)
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw new ExtensionError('扩展目录不能包含符号链接')
    if (info.isDirectory()) {
      if (target) await mkdir(join(target, rel), { recursive: true, mode: 0o700 })
      await collect(source, rel, digest, state, target)
      continue
    }
    if (!info.isFile()) throw new ExtensionError('扩展目录只能包含普通文件')
    if (++state.files > MAX_FILES) throw new ExtensionError('扩展文件数量超过上限')
    if (info.size > MAX_FILE_BYTES) throw new ExtensionError('扩展单个文件超过大小上限')
    const data = await readFile(path)
    if (data.length > MAX_FILE_BYTES) throw new ExtensionError('扩展单个文件超过大小上限')
    if ((state.total += data.length) > MAX_TOTAL_BYTES) throw new ExtensionError('扩展总大小超过上限')
    if (target) await writeFile(join(target, rel), data, { flag: 'wx', mode: 0o600 })
    digest[rel] = createHash('sha256').update(data).digest('hex')
  }
}
async function scan(directory: string): Promise<SnapshotDigest> {
  const info = await lstat(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ExtensionError('扩展目录无效')
  const digest: SnapshotDigest = {}
  await collect(directory, '', digest, { files: 0, total: 0 })
  return digest
}
export async function snapshotLocalDirectory(source: string, target: string): Promise<SnapshotDigest> {
  const info = await lstat(source)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ExtensionError('请选择有效的已解压扩展目录')
  const digest: SnapshotDigest = {}
  await collect(source, '', digest, { files: 0, total: 0 }, target)
  return digest
}
export const digestDirectory = scan
export async function verifySnapshot(directory: string, expected: SnapshotDigest): Promise<void> {
  const actual = await scan(directory)
  const keys = Object.keys(expected)
  if (keys.length !== Object.keys(actual).length || keys.some((key) => actual[key] !== expected[key])) {
    throw new ExtensionError('扩展文件已被修改或损坏，请重新安装')
  }
}
const PERMISSION_HINT = '风险：扩展可以读取或修改您访问的网站内容，请仅安装可信来源。'
const PERMISSION_HINT_LENGTH = `权限：\n风险：${PERMISSION_HINT}`.length
function displayLength(permissions: string[]): number {
  if (!permissions.length) return `权限：无\n风险：${PERMISSION_HINT}`.length
  return PERMISSION_HINT_LENGTH + permissions.reduce((sum, item) => sum + item.length, 0) + (permissions.length - 1)
}
const stringList = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
export async function readExtensionManifest(directory: string): Promise<ExtensionManifestInfo> {
  let manifest: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse((await readFile(join(directory, 'manifest.json'), 'utf8')).replace(/^\uFEFF/, ''))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad manifest')
    manifest = parsed as Record<string, unknown>
  } catch { throw new ExtensionError('扩展缺少有效的 manifest.json') }
  if (manifest.manifest_version !== 3) throw new ExtensionError('仅支持 Manifest V3 扩展')
  let summary
  try { summary = await readBrowserExtensionManifest(directory) } catch { throw new ExtensionError('manifest.json 缺少名称或版本') }
  const rawPermissions = stringList(manifest.permissions)
  const optionalPermissions = stringList(manifest.optional_permissions)
  const hostPermissions = [
    ...rawPermissions.filter((item) => item === '<all_urls>' || item.includes('://')),
    ...stringList(manifest.host_permissions),
    ...stringList(manifest.optional_host_permissions),
  ]
  const matches = Array.isArray(manifest.content_scripts)
    ? manifest.content_scripts.flatMap((s) => (s && typeof s === 'object' && !Array.isArray(s) ? stringList((s as Record<string, unknown>).matches) : [])) : []
  const collected = [...new Set([...rawPermissions, ...optionalPermissions, ...summary.permissions, ...hostPermissions, ...matches])]
  if (collected.length > MAX_PERMISSIONS) throw new ExtensionError('扩展权限数量超过上限（最多 200 条），已拒绝安装')
  if (collected.some((item) => item.length > MAX_PERMISSION_LENGTH)) throw new ExtensionError('扩展单条权限超过长度上限，已拒绝安装')
  const permissions = collected.map((item) => cleanText(item, MAX_PERMISSION_LENGTH)).filter(Boolean)
  if (displayLength(permissions) > MAX_PERMISSIONS_DISPLAY) {
    throw new ExtensionError('扩展权限总长度超过展示上限，已拒绝安装')
  }
  const action = manifest.action && typeof manifest.action === 'object' && !Array.isArray(manifest.action) ? (manifest.action as Record<string, unknown>) : undefined
  let popupPath: string | null = null
  const rawPopup = typeof action?.default_popup === 'string' ? action.default_popup.trim() : ''
  if (rawPopup) {
    try {
      const url = new URL(rawPopup, `chrome-extension://${'a'.repeat(32)}/`)
      if (url.protocol === 'chrome-extension:' && url.hostname === 'a'.repeat(32) && url.pathname && url.pathname !== '/') {
        popupPath = cleanText(url.pathname.replace(/^\/+/, '') + url.search + url.hash, 2048)
      }
    } catch { popupPath = null }
  }
  return {
    name: cleanText(summary.name, 256) || '未命名扩展', version: cleanText(summary.version, 64), permissions, popupPath,
    key: typeof manifest.key === 'string' ? manifest.key.trim() : undefined,
  }
}
