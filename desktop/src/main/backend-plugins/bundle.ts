import { createHash } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { open, realpath, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { backendManifestSchema, type BackendManifest, type BackendTool } from '@best/contracts'
import { AgentError } from '../agent/errors'

export type BackendBundle = {
  manifest: BackendManifest
  digest: string
  files: { path: string; text: string }[]
  bytes: number
}

const PLUGIN_MANIFEST = 'plugin.json'
const MAX_FILE_BYTES = 256 * 1024
const MAX_MANIFEST_BYTES = 32 * 1024
const MAX_TOTAL_BYTES = 512 * 1024
const MAX_STRING_LENGTH = 8192
const O_NOFOLLOW_ANY = 0x20000000
const OPEN_FLAGS =
  fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (process.platform === 'darwin' ? O_NOFOLLOW_ANY : 0)

function fail(message: string): never {
  throw new AgentError(message)
}

function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.includes('\0') || isAbsolute(path)) return false
  const segments = path.split('/')
  return segments.every(
    (segment) => segment.length > 0 && segment !== '.' && segment !== '..' && !segment.startsWith('.'),
  )
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function hasDirectoryConflict(paths: string[]): boolean {
  const set = new Set(paths)
  for (const path of paths) {
    const segments = path.split('/')
    for (let i = 1; i < segments.length; i += 1) {
      if (set.has(segments.slice(0, i).join('/'))) return true
    }
  }
  return false
}

function hasCaseConflict(paths: string[]): boolean {
  const seen = new Map<string, string>()
  for (const path of paths) {
    const key = path.toLowerCase()
    const existing = seen.get(key)
    if (existing !== undefined && existing !== path) return true
    seen.set(key, path)
  }
  return false
}

function declaredPaths(manifest: BackendManifest): string[] {
  const paths = new Set<string>([PLUGIN_MANIFEST, manifest.backend.entry])
  for (const file of manifest.backend.files ?? []) paths.add(file)
  return [...paths].sort(comparePaths)
}

function digestOf(files: { path: string; text: string }[]): string {
  const hash = createHash('sha256')
  for (const file of files) {
    hash.update(file.path, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(file.text, 'utf8')
    hash.update('\0', 'utf8')
  }
  return hash.digest('hex')
}

function decodeUtf8(buffer: Buffer): string {
  if (buffer.includes(0)) fail('插件文件包含非法字符，无法读取。')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    fail('插件文件不是有效的 UTF-8 文本。')
  }
}

async function readRegularFile(root: string, path: string, maxBytes: number): Promise<Buffer> {
  if (!isSafeRelativePath(path)) fail('插件文件路径不安全。')
  const target = join(root, ...path.split('/'))
  if (!isInside(root, target)) fail('插件文件路径超出插件目录。')

  let handle: FileHandle | undefined
  try {
    handle = await open(target, OPEN_FLAGS)
    const before = await handle.stat({ bigint: true })
    if (!before.isFile()) fail('插件目录只能包含普通文件。')
    if (before.nlink !== 1n) fail('插件文件不能是硬链接。')
    if (before.size > BigInt(maxBytes)) fail('插件文件超过大小限制。')

    const size = Number(before.size)
    const buffer = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset)
      if (bytesRead <= 0) fail('插件文件读取不完整。')
      offset += bytesRead
    }

    const after = await handle.stat({ bigint: true })
    if (
      !after.isFile() ||
      after.nlink !== 1n ||
      after.size !== before.size ||
      after.ino !== before.ino ||
      after.dev !== before.dev ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    ) {
      fail('插件文件在读取过程中发生变化。')
    }
    if (buffer.byteLength > maxBytes) fail('插件文件超过大小限制。')
    return buffer
  } catch (error) {
    if (error instanceof AgentError) throw error
    return fail('无法读取插件文件，请确认目录与文件权限。')
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function parseManifest(text: string): BackendManifest {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    fail('plugin.json 不是有效的 JSON。')
  }
  const parsed = backendManifestSchema.safeParse(raw)
  if (!parsed.success) fail('plugin.json 不符合插件清单格式。')
  return parsed.data
}

export async function readBackendBundle(root: string): Promise<BackendBundle> {
  if (!isAbsolute(root) || root.includes('\0')) fail('插件目录路径无效。')
  let realRoot: string
  try {
    realRoot = await realpath(root)
  } catch {
    fail('无法解析插件目录路径。')
  }
  if (realRoot !== root) fail('插件目录不能是符号链接。')

  const manifestBuffer = await readRegularFile(realRoot, PLUGIN_MANIFEST, MAX_MANIFEST_BYTES)
  const manifest = parseManifest(decodeUtf8(manifestBuffer))

  const paths = declaredPaths(manifest)
  if (hasDirectoryConflict(paths)) fail('插件文件路径存在目录冲突。')
  if (hasCaseConflict(paths)) fail('插件文件路径存在大小写冲突。')

  const files: { path: string; text: string }[] = [{ path: PLUGIN_MANIFEST, text: decodeUtf8(manifestBuffer) }]
  let bytes = manifestBuffer.byteLength

  for (const path of paths) {
    if (path === PLUGIN_MANIFEST) continue
    const buffer = await readRegularFile(realRoot, path, MAX_FILE_BYTES)
    bytes += buffer.byteLength
    if (bytes > MAX_TOTAL_BYTES) fail('插件文件总大小超过限制。')
    files.push({ path, text: decodeUtf8(buffer) })
  }

  return { manifest, digest: digestOf(files), files, bytes }
}

export function verifyBackendBundle(value: BackendBundle): void {
  const parsed = backendManifestSchema.safeParse(value.manifest)
  if (!parsed.success) fail('插件清单校验失败。')
  const manifest = parsed.data

  const expectedPaths = [PLUGIN_MANIFEST, ...declaredPaths(manifest).filter((p) => p !== PLUGIN_MANIFEST)]
  if (hasDirectoryConflict(expectedPaths)) fail('插件文件路径存在目录冲突。')
  if (hasCaseConflict(expectedPaths)) fail('插件文件路径存在大小写冲突。')

  if (value.files.length !== expectedPaths.length) fail('插件文件列表与清单不一致。')
  let bytes = 0
  for (let i = 0; i < expectedPaths.length; i += 1) {
    const file = value.files[i]
    if (!file || file.path !== expectedPaths[i]) fail('插件文件顺序或路径与清单不一致。')
    if (typeof file.text !== 'string' || file.text.includes('\0')) fail('插件文件内容无效。')
    const size = Buffer.byteLength(file.text, 'utf8')
    const limit = file.path === PLUGIN_MANIFEST ? MAX_MANIFEST_BYTES : MAX_FILE_BYTES
    if (size > limit) fail('插件文件超过大小限制。')
    bytes += size
  }
  if (bytes > MAX_TOTAL_BYTES || bytes !== value.bytes) fail('插件文件总大小不一致。')

  const manifestFile = value.files[0]
  if (!manifestFile || manifestFile.path !== PLUGIN_MANIFEST) fail('缺少 plugin.json。')
  const reparsed = parseManifest(manifestFile.text)
  if (!isDeepStrictEqual(reparsed, manifest)) fail('插件清单内容不一致。')

  if (digestOf(value.files) !== value.digest) fail('插件内容摘要不一致。')
}

function isScalar(value: unknown): boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function matchesScalar(schema: Record<string, unknown>, value: unknown): boolean {
  const type = schema.type
  if (type === 'string') {
    if (typeof value !== 'string') return false
    const maxLength = typeof schema.maxLength === 'number' ? schema.maxLength : MAX_STRING_LENGTH
    return value.length <= maxLength
  }
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (type === 'boolean') return typeof value === 'boolean'
  return false
}

export function checkedBackendArgs(tool: BackendTool, args: Record<string, unknown>): Record<string, unknown> {
  const schema = tool.inputSchema as Record<string, unknown>
  if (schema.type !== 'object') fail('工具参数定义无效。')
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    fail('工具参数必须是对象。')
  }

  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
  const result: Record<string, unknown> = {}

  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(properties, key)) {
      fail(`工具参数包含未声明的字段：${key}`)
    }
    const propSchema = properties[key]
    if (!propSchema || !isScalar(propSchema.type)) fail('工具参数定义无效。')
    const value = args[key]
    if (!matchesScalar(propSchema, value)) fail(`工具参数类型或长度不符合要求：${key}`)
    result[key] = value
  }

  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(result, key)) {
      fail(`缺少必填工具参数：${key}`)
    }
  }

  return result
}
