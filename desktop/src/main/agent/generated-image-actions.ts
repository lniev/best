import { createHash } from 'node:crypto'
import { lstatSync, type BigIntStats } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { app, clipboard, ClipboardItem, dialog, nativeImage, shell, type BrowserWindow } from 'electron'
import {
  executionImageSchema, generatedImageActionSchema, type ExecutionImage, type GeneratedImageAction,
} from '@best/contracts'
import { executionImageData } from '../filesystem/execution-images'
import { reviewable } from '../filesystem/explorer'
import { directory, identity } from '../projects/access'
import { AgentError, ensure } from './errors'
import { writeNewFile } from './write-new-file'

type SavedImage = { root: string; path: string; parent: string; version: string; digest: string }
const missing = '图片已移动或更改，请重新保存后再定位'

function version(stat: BigIntStats) {
  ensure(stat.isFile() && stat.nlink === 1n, missing)
  return [identity(stat), stat.mode, stat.size, stat.ctimeNs, stat.mtimeNs].join(':')
}

function validDestination(root: string, path: string, project: boolean, extensions: string[]) {
  ensure(
    isAbsolute(path) && !!basename(path) && join(dirname(path), basename(path)) === path &&
      !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(path),
    '保存路径无效',
  )
  ensure(extensions.includes(extname(path).slice(1).toLowerCase()), '请使用与原图一致的文件扩展名')
  if (project) {
    const name = relative(root, path)
    ensure(reviewable(name) && !/\.app\//i.test(name), '请选择当前项目中的普通文件夹')
  } else {
    // Only "save" owns a project write lock. Case and Unicode variants on
    // macOS must not allow the download dialog to bypass that lock.
    const name = relative(root.normalize().toLowerCase(), path.normalize().toLowerCase())
    ensure(name.startsWith('..' + sep) || isAbsolute(name), '项目内保存请使用“保存到项目”')
  }
}

async function clipboardImage(bytes: Buffer, webp: boolean) {
  // Electron cannot decode WebP on every platform. Convert one frame only
  // for the native clipboard and keep saved files in their original format.
  if (webp) {
    const { default: sharp } = await import('sharp')
    bytes = await sharp(bytes, { limitInputPixels: 24_000_000, pages: 1, failOn: 'error' })
      .autoOrient().png().toBuffer()
  }
  const image = nativeImage.createFromBuffer(bytes)
  ensure(!image.isEmpty(), '无法解码原图，请尝试下载')
  const png = image.toPNG()
  ensure(png.length > 0, '无法复制图片，请尝试下载')
  return new ClipboardItem({ 'image/png': new Blob([Uint8Array.from(png)], { type: 'image/png' }) })
}

export function createGeneratedImageActions(owner: BrowserWindow) {
  // The caller scopes this closure to one signed-in manager. Keep only the
  // last successful native selection per image, never a renderer-supplied path.
  const saved = new Map<string, SavedImage>()
  return async function generatedImageAction(
    input: GeneratedImageAction,
    image: ExecutionImage,
    root: string,
    guard: () => void,
  ): Promise<boolean> {
    const check = () => {
      try {
        guard()
      } catch {
        throw new AgentError('图片操作已失效，请在原窗口重新点击')
      }
    }
    try {
      check()
      const { action, taskId, imageId } = generatedImageActionSchema.parse(input)
      const { dataUrl } = executionImageSchema.parse(image)
      const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64')
      ensure(executionImageData(bytes).dataUrl === dataUrl, '原图格式无效')
      const webp = dataUrl.startsWith('data:image/webp;')
      if (action === 'copy') {
        const copy = await clipboardImage(bytes, webp)
        check()
        await clipboard.write([copy])
        return true
      }
      const key = taskId + '/' + imageId
      const digest = createHash('sha256').update(bytes).digest('hex')
      if (action === 'reveal') {
        const entry = saved.get(key)
        ensure(entry && entry.root === root && entry.digest === digest, '请先保存或下载这张图片')
        try {
          ensure(directory(dirname(entry.path)) === entry.parent, missing)
          ensure(version(lstatSync(entry.path, { bigint: true })) === entry.version, missing)
        } catch {
          saved.delete(key)
          throw new AgentError(missing)
        }
        check()
        shell.showItemInFolder(entry.path)
        return true
      }
      const project = action === 'save'
      const extensions = webp ? ['webp'] : dataUrl.startsWith('data:image/jpeg;') ? ['jpg', 'jpeg'] : ['png']
      const folder = project ? root : app.getPath('downloads')
      check()
      const choice = await dialog.showSaveDialog(owner, {
        title: project ? '保存图片到项目' : '下载图片',
        buttonLabel: project ? '保存' : '下载',
        defaultPath: join(folder, 'Everon-' + imageId.slice(0, 8) + '.' + extensions[0]),
        filters: [{ name: '图片', extensions }],
      })
      check()
      if (choice.canceled || !choice.filePath) return false
      const path = choice.filePath
      validDestination(root, path, project, extensions)
      const receipt = await writeNewFile(path, bytes, check)
      check()
      saved.delete(key)
      if (saved.size >= 256) saved.delete(saved.keys().next().value!)
      saved.set(key, { root, path, digest, parent: receipt.parent, version: version(receipt.saved) })
      return true
    } catch (error) {
      if (error instanceof AgentError) throw error
      throw new AgentError('图片操作失败，请检查图片和本机文件权限')
    }
  }
}
