import { constants } from 'node:fs'
import { lstat, open, realpath, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { BrowserTurn } from './backend'
import { allowed } from '../../filesystem/files'
import { noFollowAny } from '../../projects/access'
import { BrowserError } from './backend'

const LIMIT = 8 * 1024 * 1024
const types: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export async function upload(turn: BrowserTurn, path: string, url: string, check: () => void) {
  const ext = extname(path).toLowerCase()
  if (!allowed(path) || !Object.hasOwn(types, ext)) throw new BrowserError('请选择项目内的普通图片、文档或数据文件。')
  if (!turn.root || turn.remote) throw new BrowserError('远程浏览器不允许访问项目文件。')
  const target = join(turn.root, path)
  const info = await lstat(target)
  if (!info.isFile() || info.nlink !== 1 || info.size > LIMIT || (await realpath(target)) !== target)
    throw new BrowserError('不可上传链接、特殊文件或超过 8 MB 的文件。')
  const flags = process.platform === 'darwin' ? noFollowAny : (constants.O_NOFOLLOW ?? 0)
  const file = await open(target, constants.O_RDONLY | flags | (constants.O_NONBLOCK ?? 0))
  const bytes = Buffer.alloc(info.size)
  try {
    const exact = await file.stat()
    if (
      exact.dev !== info.dev ||
      exact.ino !== info.ino ||
      !exact.isFile() ||
      exact.size !== bytes.length ||
      (await realpath(target)) !== target
    )
      throw new BrowserError('文件已变化。')
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    if (bytesRead !== bytes.length || (await file.stat()).mtimeMs !== info.mtimeMs)
      throw new BrowserError('文件已变化。')
  } finally {
    await file.close()
  }
  check()
  const origin = new URL(url).origin
  if (
    !(await turn.approve('上传项目文件', path + ' → ' + origin, {
      kind: 'network',
      tool: 'browser.upload',
      target: origin,
    }))
  )
    throw new BrowserError('上传已取消。')
  check()
  return { name: basename(path), data: bytes.toString('base64'), type: types[ext] }
}

export async function save(turn: BrowserTurn, check: () => void, name: string, content: Buffer) {
  check()
  if (!turn.root || turn.remote) throw new BrowserError('远程浏览器不允许写入项目文件。')
  const path = join(turn.root, name)
  await writeFile(path, content, { flag: 'wx', mode: 0o600 })
  try {
    check()
  } catch (error) {
    await unlink(path).catch(() => {})
    throw error
  }
  turn.fileEdit?.({ id: 'browser-' + randomUUID(), phase: 'done', path: name })
  return name
}

export async function download(
  turn: BrowserTurn,
  wc: WebContents,
  href: string,
  check: () => void,
  signal: AbortSignal,
) {
  const url = URL.parse(href)
  if (
    !url ||
    url.origin !== new URL(wc.getURL()).origin ||
    url.username ||
    url.password ||
    !/^https?:$/.test(url.protocol)
  )
    throw new BrowserError('仅支持当前站点的普通下载链接。')
  check()
  const response = await wc.session.fetch(url.href, {
    method: 'GET',
    credentials: 'include',
    redirect: 'error',
    signal: AbortSignal.any([turn.signal, signal, AbortSignal.timeout(15000)]),
  })
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const ext = Object.keys(types).find((key) => types[key] === mime)
  if (!response.ok || !response.body || !ext || Number(response.headers.get('content-length')) > LIMIT) {
    await response.body?.cancel()
    throw new BrowserError('仅支持下载 8 MB 以内的图片、文档和数据文件。')
  }
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      check()
      if (chunk.done) break
      size += chunk.value.byteLength
      if (size > LIMIT) throw new BrowserError('下载超过 8 MB。')
      chunks.push(Buffer.from(chunk.value))
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return save(turn, check, 'best-download-' + randomUUID() + ext, Buffer.concat(chunks))
}
