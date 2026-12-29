import { execFile } from 'node:child_process'
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, type BigIntStats } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { promisify } from 'node:util'
import { nativeImage } from 'electron'
import { imageSize } from 'image-size'
import type { ChatLinkRequest, ChatLinkResult } from '@best/contracts'
import {
  directory,
  guarded,
  identity,
  localToolsAvailable,
  readFlags,
  requireTool,
  type Access,
} from '../projects/access'
import { chatLinkPath } from './chat-link-path'
import { conflict, target } from './files'
import { reviewable } from './explorer'

type Actions = {
  confirm(title: string, detail: string, signal: AbortSignal): Promise<boolean>
  launch(path: string): Promise<string>
  preview(path: string): void
}

const imageTypes = new Map([
  ['.jpg', 'jpeg'],
  ['.jpeg', 'jpeg'],
  ['.png', 'png'],
  ['.webp', 'webp'],
  ['.gif', 'gif'],
])
const textDocuments = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.log', '.csv'])
const documents = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.rtf',
  '.odt',
  '.ods',
  '.odp',
  '.pages',
  '.numbers',
])
const execute = promisify(execFile)

function stamp(stat: BigIntStats) {
  return [identity(stat), stat.mode, stat.nlink, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')
}

function ordinary(path: string) {
  const stat = lstatSync(path, { bigint: true })
  requireTool(stat.isFile() && stat.nlink === 1n, '仅支持普通文件，不允许链接')
  return stat
}

function readImage(path: string, stat: BigIntStats, mime: string, open: boolean, inspect?: (bytes: Buffer) => void) {
  requireTool(stat.size > 0n && stat.size <= 8n * 1024n * 1024n, '请使用不超过 8 MiB 的图片')
  const fd = openSync(path, readFlags)
  const data = Buffer.alloc(Number(stat.size))
  try {
    requireTool(stamp(fstatSync(fd, { bigint: true })) === stamp(stat), conflict)
    for (let offset = 0; offset < data.length;) {
      const count = readSync(fd, data, offset, data.length - offset, offset)
      requireTool(count > 0, conflict)
      offset += count
    }
    requireTool(stamp(fstatSync(fd, { bigint: true })) === stamp(stat), conflict)
  } finally {
    closeSync(fd)
  }
  if (mime === 'svg+xml') {
    // Only a passive image source may reach the renderer. Do not load the SVG
    // as a document, navigate to it or inject markup into the chat DOM.
    requireTool(data.length <= 192 * 1024, 'SVG 文件过大')
    const svg = new TextDecoder('utf-8', { fatal: true }).decode(data)
    requireTool(
      /<svg(?:\s|>)/i.test(svg) &&
        !/<(?:!DOCTYPE|!ENTITY|\?xml-stylesheet|(?:\w+:)?(?:script|foreignObject|iframe|object|embed|image|animate\w*|set)\b)|\bon[\w:-]+\s*=|@import|(?:href\s*=\s*["']|url\(\s*["']?)(?!#)/i.test(
          svg,
        ),
      'SVG 含有不支持的内容',
    )
    const url = 'data:image/svg+xml;base64,' + data.toString('base64')
    return open ? { image: url } : { thumbnail: url }
  }
  const { width, height, type } = imageSize(data)
  requireTool(
    type === (mime === 'jpeg' ? 'jpg' : mime) && width > 0 && height > 0 && width * height <= 24000000,
    '图片格式不匹配或超过 2400 万像素',
  )
  inspect?.(data)
  const url = () => 'data:image/' + mime + ';base64,' + data.toString('base64')
  if (open) return { image: url() }
  // Decode the checked bytes, never ask the OS to reopen a model-supplied path.
  const image = nativeImage.createFromBuffer(data)
  if (image.isEmpty()) return data.length < 70 * 1024 ? { thumbnail: url() } : {}
  const scale = Math.min(1, 100 / width, 68 / height)
  const thumbnail = image
    .resize({
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale)),
    })
    .toDataURL()
  return { thumbnail }
}

// Only the validated, completed task supplies this relative path. The
// .temp exception is image-only and never broadens file or command access.
export function readTaskImage(project: Access, path: string, open: boolean, inspect?: (bytes: Buffer) => void): ChatLinkResult {
  const visible = path.startsWith('.temp/') ? path.slice(6) : path
  const extension = extname(path).toLowerCase()
  const mime = extension === '.svg' ? 'svg+xml' : imageTypes.get(extension)
  requireTool(localToolsAvailable && mime && reviewable(visible) && path.length <= 1024)
  project.current()
  const absolute = join(project.root, path)
  const parent = directory(dirname(absolute))
  const stat = ordinary(absolute)
  const image = readImage(absolute, stat, mime, open, inspect)
  project.current()
  requireTool(directory(dirname(absolute)) === parent && stamp(ordinary(absolute)) === stamp(stat), conflict)
  return { kind: 'image', path, bytes: Number(stat.size), ...image }
}

async function pdfPages(absolute: string, signal: AbortSignal) {
  // Spotlight may have no entry for just-created or unindexed documents.
  try {
    const { stdout } = await execute('/usr/bin/mdls', ['-raw', '-name', 'kMDItemNumberOfPages', absolute], {
      signal,
      timeout: 500,
      maxBuffer: 1024,
      env: { LC_ALL: 'C' },
    })
    const pages = Number(stdout.trim())
    if (Number.isSafeInteger(pages) && pages > 0) return pages
  } catch {
    // Optional metadata must not prevent Quick Look.
  }
}

function applicationStamp(absolute: string) {
  const contents = join(absolute, 'Contents')
  const executableDir = join(contents, 'MacOS')
  const dirs = [absolute, contents, executableDir].map(directory)
  const info = stamp(ordinary(join(contents, 'Info.plist')))
  const entries: string[] = []
  const folder = opendirSync(executableDir)
  let count = 0
  try {
    for (let entry = folder.readSync(); entry; entry = folder.readSync()) {
      requireTool(entry.isFile() && ++count <= 128, '无法核对应用程序')
      const executable = ordinary(join(executableDir, entry.name))
      if (executable.mode & 0o111n) entries.push(entry.name + ':' + stamp(executable))
    }
  } finally {
    folder.closeSync()
  }
  requireTool(entries.length, '未找到应用程序的可执行文件')
  return JSON.stringify([dirs, info, entries.sort()])
}

export async function resolveChatLink(
  project: Access,
  request: ChatLinkRequest,
  signal: AbortSignal,
  actions: Actions,
): Promise<ChatLinkResult> {
  return guarded(async () => {
    requireTool(localToolsAvailable, '本机文件预览需要 macOS 11 或更高版本')
    const current = () => {
      requireTool(!signal.aborted, '已停止打开链接')
      project.current()
    }
    current()
    const { path, position, installed } = chatLinkPath(project.root, request.href)
    const { absolute, parent } = installed
      ? { absolute: installed, parent: directory(dirname(installed)) }
      : target(project, path)
    const stat = lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
    requireTool(stat, '目标已移动或不存在')
    const verify = () => {
      current()
      requireTool(
        directory(dirname(absolute)) === parent &&
          stamp(lstatSync(absolute, { bigint: true })) === stamp(stat),
        conflict,
      )
    }
    const ext = extname(path).toLowerCase()
    const open = request.op === 'open'
    if (ext === '.app' || ext === '.command') {
      requireTool(!position.line && !request.href.includes('#'), '程序链接不支持行号或定位片段')
      const app = ext === '.app'
      if (app) requireTool(stat.isDirectory(), '无法核对应用目录')
      else requireTool(stat.isFile() && stat.nlink === 1n && !!(stat.mode & 0o111n), '脚本不可执行')
      const bundle = app && applicationStamp(absolute)
      if (open) {
        const ok = await actions.confirm(
          app ? '启动本机应用' : '执行本机脚本',
          absolute +
            '\n\n此操作将以你的系统账户运行，可能读取或修改文件、执行命令和访问网络。请仅打开你信任的程序。',
          signal,
        )
        requireTool(ok === true, '已取消启动')
        verify()
        if (app) requireTool(bundle === applicationStamp(absolute), conflict)
        // Orca 1.4.214 system-default-open-path.ts (MIT). macOS shell.openPath
        // reports success as an empty string. No CLI, arguments or URL schemes.
        requireTool((await actions.launch(absolute)) === '', '系统未能打开该程序')
      }
      return { kind: 'app', path }
    }
    if (stat.isDirectory()) {
      directory(absolute)
      return { kind: 'folder', path }
    }
    requireTool(stat.isFile() && stat.nlink === 1n, '仅支持普通文件，不允许链接')
    const bytes = Number(stat.size)
    const mime = imageTypes.get(ext)
    if (mime) {
      const result = readImage(absolute, stat, mime, open)
      verify()
      return { kind: 'image', path, bytes, ...result }
    }
    if (documents.has(ext)) {
      const pages = !open && ext === '.pdf' ? await pdfPages(absolute, signal) : undefined
      verify()
      if (open) actions.preview(absolute)
      return { kind: 'document', path, bytes, ...(pages && { pages }) }
    }
    if (textDocuments.has(ext)) return { kind: 'document', path, bytes, inline: true, ...position }
    return { kind: 'code', path, bytes, ...position }
  })
}
