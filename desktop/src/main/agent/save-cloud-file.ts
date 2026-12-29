import { type BigIntStats } from 'node:fs'
import { lstat, link, mkdtemp, open, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { cloudAttachmentSchema, successResponseSchema, cloudFileParamsSchema } from '@best/contracts'
import type { BrowserWindow } from 'electron'
import { dialog } from 'electron'
import type { z } from 'zod'
import { AgentError, ensure } from './errors'

// Only the verified file name reaches the native dialog. Paths, tokens and raw
// error details never cross the IPC boundary or return to the renderer.
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024
const TIMEOUT_MS = 15_000
const fileSchema = successResponseSchema(cloudAttachmentSchema)

type Guards = {
  valid: () => boolean
  foreground: () => boolean
  owner: () => BrowserWindow
  accessToken: () => string | undefined
}

function decodeAttachment(attachment: z.infer<typeof cloudAttachmentSchema>) {
  if (attachment.kind === 'text') return Buffer.from(attachment.text, 'utf8')
  const encoded = attachment.data.slice(attachment.data.indexOf(',') + 1)
  const size =
    (encoded.length * 3) / 4 -
    (encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0)
  ensure(encoded.length % 4 === 0 && size <= MAX_ATTACHMENT_BYTES, '云文件过大，无法保存')
  const bytes = Buffer.from(encoded, 'base64')
  ensure(bytes.length === size && bytes.toString('base64') === encoded, '云文件内容无效')
  return bytes
}

async function readLimited(response: Response) {
  const declared = response.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared.trim())) {
    const length = Number(declared)
    if (length > MAX_RESPONSE_BYTES) {
      response.body?.cancel().catch(() => {})
      throw new AgentError('云文件响应过大')
    }
  }
  if (!response.body) throw new AgentError('云文件响应格式异常')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        reader.cancel().catch(() => {})
        throw new AgentError('云文件响应过大')
      }
      chunks.push(value)
    }
  } catch (error) {
    reader.cancel().catch(() => {})
    if (error instanceof AgentError) throw error
    throw new AgentError('云文件读取失败，请稍后重试')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total))
  } catch {
    throw new AgentError('云文件响应格式异常')
  }
}

async function writeNewFile(path: string, bytes: Buffer, token: string, guards: Guards) {
  const parentPath = dirname(path)
  let parent: BigIntStats | undefined
  try {
    parent = await lstat(parentPath, { bigint: true })
  } catch {
    throw new AgentError('无法访问保存位置，请检查目录权限')
  }
  ensure(parent.isDirectory(), '保存位置不是文件夹')
  ensure(!parent.isSymbolicLink(), '保存位置不能是链接')
  ensure(
    guards.valid() && guards.foreground() && guards.accessToken() === token,
    '登录状态已变化，请重新登录',
  )
  const folder = await mkdtemp(join(parentPath, '.best-save-')).catch(() => {
    throw new AgentError('无法访问保存位置，请检查目录权限')
  })
  const temp = join(folder, 'data')
  let published = false
  try {
    let handle: FileHandle | undefined
    try {
      handle = await open(temp, 'wx', 0o600)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
        ensure(bytesWritten > 0)
        offset += bytesWritten
      }
      ensure(offset === bytes.length, '目标文件写入不完整')
      await handle.sync()
    } finally {
      await handle?.close().catch(() => {})
    }
    const current = await lstat(parentPath, { bigint: true }).catch(() => undefined)
    ensure(
      current?.isDirectory() &&
        current.dev === parent.dev &&
        current.ino === parent.ino,
      '无法访问保存位置，请检查目录权限',
    )
    ensure(
      guards.valid() && guards.foreground() && guards.accessToken() === token,
      '登录状态已变化，请重新登录',
    )
    try {
      await link(temp, path)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'EEXIST')
        throw new AgentError('目标文件已存在或不能是链接，请选择其他文件名')
      throw new AgentError('无法创建目标文件，请检查保存位置权限')
    }
    try {
      await unlink(temp)
    } catch {
      // The published file keeps the temp name; it is never unlinked.
    }
    published = true
  } catch (error) {
    if (error instanceof AgentError) throw error
    throw new AgentError('无法完成文件保存，请检查保存位置权限或磁盘空间')
  } finally {
    if (!published) await unlink(temp).catch(() => {})
    await rmdir(folder).catch(() => {})
  }
}

export function createCloudFileSaver(api: string, guards: Guards) {
  return async function saveCloudFile(id: unknown): Promise<boolean> {
    try {
      const fileId = cloudFileParamsSchema.shape.id.parse(id)
      ensure(guards.valid() && guards.foreground(), '请在本机窗口重新点击')
      const token = guards.accessToken()
      ensure(token, '请先登录 Best')
      const signal = AbortSignal.timeout(TIMEOUT_MS)
      const target = api + '/api/agent/files/' + fileId
      let response: Response
      try {
        response = await fetch(target, {
          method: 'GET',
          headers: { Origin: api, Authorization: 'Bearer ' + token },
          credentials: 'omit',
          redirect: 'error',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
          signal,
        })
      } catch {
        throw new AgentError('云文件服务暂时无法连接，请检查网络后重试')
      }
      let raw: string
      try {
        ensure(
          guards.valid() && guards.foreground() && guards.accessToken() === token,
          '登录状态已变化，请重新登录',
        )
        if (response.status === 401 || response.status === 403)
          throw new AgentError('登录状态已失效，请重新登录')
        ensure(response.status === 200 && !response.redirected, '云文件暂不可用，请稍后重试')
        ensure(
          /^application\/json(;|$)/i.test(response.headers.get('content-type') ?? ''),
          '云文件响应格式异常',
        )
        ensure(
          response.url === '' || response.url === new URL(target).href,
          '云文件响应地址异常',
        )
        raw = await readLimited(response)
      } catch (error) {
        // Release the body when the response is rejected before being read.
        response.body?.cancel().catch(() => {})
        throw error
      }
      let attachment: z.infer<typeof cloudAttachmentSchema>
      try {
        attachment = fileSchema.parse(JSON.parse(raw)).data
      } catch {
        throw new AgentError('云文件响应格式异常')
      }
      const bytes = decodeAttachment(attachment)
      ensure(
        guards.valid() && guards.foreground() && guards.accessToken() === token,
        '登录状态已变化，请重新登录',
      )
      const selected = await dialog.showSaveDialog(guards.owner(), {
        title: '保存云文件',
        buttonLabel: '保存',
        defaultPath: attachment.name,
        properties: process.platform === 'darwin' ? ['createDirectory'] : [],
      })
      if (selected.canceled || !selected.filePath) return false
      ensure(
        guards.valid() && guards.foreground() && guards.accessToken() === token,
        '登录状态已变化，请重新登录',
      )
      const destination = selected.filePath
      ensure(
        isAbsolute(destination) &&
          !!basename(destination) &&
          join(dirname(destination), basename(destination)) === destination,
        '保存路径无效',
      )
      await writeNewFile(destination, bytes, token, guards)
      ensure(
        guards.valid() && guards.foreground() && guards.accessToken() === token,
        '登录状态已变化，请重新登录',
      )
      return true
    } catch (error) {
      if (error instanceof AgentError) throw error
      throw new AgentError('云文件保存失败，请重试')
    }
  }
}
