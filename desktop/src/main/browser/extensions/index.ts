// 浏览器扩展生命周期：账号隔离、快照校验、原生确认、启停卸载与受限 popup。
// 扩展会话加载参考 Orca MIT（desktop/third-party/orca-LICENSE.txt）：
// src/main/browser/extensions/profile-sessions/browser-extension-session-load.ts.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { app, BrowserWindow, dialog, session as electronSession } from 'electron'
import { z } from 'zod'
import type { SidebarBrowserCommand, SidebarBrowserState } from '@best/contracts'
import { stageStoreExtension } from './store'
import {
  cleanText, digestDirectory, ExtensionError, extensionIdFromKey, MAX_PERMISSIONS, MAX_PERMISSIONS_DISPLAY,
  MAX_PERMISSION_LENGTH, privateDirectory, readExtensionManifest, removePrivateDirectory, snapshotLocalDirectory,
  verifySnapshot,
  type ExtensionManifestInfo, type SnapshotDigest,
} from './local'
type ExtensionList = NonNullable<SidebarBrowserState['extensions']>
type ExtensionItem = ExtensionList[number]
type Source = 'local' | 'store' | 'imported'
type Action = 'enable' | 'disable' | 'remove' | 'popup'
const recordSchema = z.object({
  id: z.string().min(1).max(128), name: z.string().max(256), version: z.string().max(64),
  enabled: z.boolean(), permissions: z.array(z.string().max(2048)).max(200),
  source: z.enum(['local', 'store', 'imported']), popup: z.boolean(), error: z.string().max(512).optional(),
  dir: z.string().min(1).max(128), digest: z.record(z.string().max(2048), z.string().max(64)),
  popupPath: z.string().max(2048).nullable().optional(),
})
type ExtensionRecord = z.infer<typeof recordSchema>
type Entry = { record: ExtensionRecord; loaded: boolean }
const registrySchema = z.object({ version: z.literal(1), items: z.array(recordSchema).max(50) })
const activeScopes = new Map<string, Promise<void>>()
// 商店下载使用独立临时会话：隔离 Cookie、阻止 guest 视图，不影响已启用扩展的会话。
function createStoreSession(): Electron.Session {
  const storeSession = electronSession.fromPartition(`store-${randomUUID()}`, { cache: false })
  try { storeSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !!details.webContents })) } catch { /* 不阻塞 */ }
  try { storeSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false)) } catch { /* 不阻塞 */ }
  return storeSession
}
function errorText(error: unknown, fallback: string): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return cleanText(raw.trim() || fallback, 512)
}
function normalizeError(error: unknown): ExtensionError {
  return error instanceof ExtensionError ? error : new ExtensionError(errorText(error, '扩展操作失败'))
}
function isOwnExtensionUrl(id: string, raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'chrome-extension:' && url.hostname === id && !url.username && !url.password && !url.port
  } catch { return false }
}
export function createExtensions(
  owner: Electron.BrowserWindow,
  account: { api: string; userId: number },
  session: Electron.Session,
  ready: () => Promise<void>,
  readyStore?: (downloadSession: Electron.Session) => Promise<void>,
) {
  const scope = createHash('sha256').update(JSON.stringify([account.api, account.userId])).digest('hex')
  const root = join(app.getPath('userData'), 'browser-extensions', scope)
  const extRoot = join(root, 'extensions')
  const registryPath = join(root, 'registry.json')
  const previous = activeScopes.get(scope) ?? Promise.resolve()
  const { promise: released, resolve: release } = Promise.withResolvers<void>()
  const tail = previous.then(() => released)
  activeScopes.set(scope, tail)
  let disposed = false, startPromise: Promise<void> | null = null
  let queue: Promise<void> = Promise.resolve()
  const entries = new Map<string, Entry>()
  const popups = new Map<string, BrowserWindow>()
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = queue.then(task, task)
    queue = next.then(() => undefined, () => undefined)
    return next
  }
  function assertUsable(): void {
    if (disposed) throw new ExtensionError('浏览器扩展管理器已关闭')
  }
  function snapshot(): ExtensionList {
    return [...entries.values()].map(({ record }) => {
      const item: ExtensionItem = {
        id: record.id, name: cleanText(record.name, 256) || record.id, version: cleanText(record.version, 64), enabled: record.enabled,
        permissions: record.permissions.slice(0, 200).map((p) => cleanText(p, 2048)),
        source: record.source, popup: record.popup,
      }
      if (record.error) item.error = cleanText(record.error, 512)
      return item
    })
  }
  async function readRegistry(): Promise<ExtensionRecord[]> {
    let text: string
    try { text = await readFile(registryPath, 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw new ExtensionError('读取扩展清单失败')
    }
    try {
      const parsed = registrySchema.safeParse(JSON.parse(text))
      if (!parsed.success) throw new Error('invalid')
      return parsed.data.items
    } catch { throw new ExtensionError('扩展持久化清单已损坏') }
  }
  async function saveRegistry(): Promise<void> {
    const data = registrySchema.parse({
      version: 1, items: [...entries.values()].map(({ record }) => ({
        ...record, error: record.error ? cleanText(record.error, 512) : undefined,
      })),
    })
    await mkdir(root, { recursive: true, mode: 0o700 })
    const tmp = registryPath + '.tmp'
    await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 })
    await rename(tmp, registryPath)
  }
  function removeLoaded(id: string): void {
    try { if (session.extensions.getExtension(id)) session.extensions.removeExtension(id) } catch { /* 已卸载 */ }
  }
  async function doStart(): Promise<void> {
    await previous
    assertUsable()
    await ready()
    assertUsable()
    await mkdir(root, { recursive: true, mode: 0o700 })
    await mkdir(extRoot, { recursive: true, mode: 0o700 })
    for (const record of await readRegistry()) {
      const entry: Entry = { record: { ...record }, loaded: false }
      if (disposed) { removeLoaded(record.id); return }
      entries.set(record.id, entry)
      if (!record.enabled) continue
      delete entry.record.error
      try {
        removeLoaded(record.id)
        const directory = privateDirectory(extRoot, record.dir)
        await verifySnapshot(directory, record.digest)
        const loaded = await session.extensions.loadExtension(directory, { allowFileAccess: false })
        if (disposed) {
          removeLoaded(loaded.id); entry.loaded = false
          if (!entries.has(loaded.id)) removeLoaded(loaded.id)
          return
        }
        if (loaded.id !== record.id) {
          if (!entries.has(loaded.id)) removeLoaded(loaded.id)
          throw new ExtensionError('扩展 ID 与记录不一致')
        }
        entry.loaded = true
      } catch (error) {
        entry.loaded = false
        removeLoaded(record.id)
        entry.record.error = errorText(error, '扩展加载失败')
      }
    }
    if (disposed) return
    await saveRegistry()
  }
  function start(): Promise<void> {
    if (disposed) return Promise.reject(new ExtensionError('浏览器扩展管理器已关闭'))
    if (!startPromise) {
      startPromise = serialize(doStart).catch((error) => { startPromise = null; throw normalizeError(error) })
    }
    return startPromise
  }
  async function confirmInstall(sourceLabel: string, manifest: ExtensionManifestInfo): Promise<boolean> {
    const permissions = manifest.permissions.length ? manifest.permissions.join('、') : '无'
    const options: Electron.MessageBoxOptions = {
      type: 'warning', buttons: ['取消', '安装'], defaultId: 0, cancelId: 0, noLink: true, title: '安装浏览器扩展',
      message: cleanText(`来源：${sourceLabel}\n名称：${manifest.name} ${manifest.version}`, 1024),
      detail: cleanText(`权限：${permissions}\n风险：扩展可以读取或修改您访问的网站内容，请仅安装可信来源。`, 8000),
    }
    const result = owner.isDestroyed() ? await dialog.showMessageBox(options) : await dialog.showMessageBox(owner, options)
    return result.response === 1
  }
  async function install(storeUrl: string | undefined): Promise<ExtensionList> {
    assertUsable()
    await mkdir(extRoot, { recursive: true, mode: 0o700 })
    const dirName = randomUUID()
    const directory = privateDirectory(extRoot, dirName)
    let created = false
    let manifest: ExtensionManifestInfo
    let expectedId: string | undefined
    let source: Source
    let sourceLabel: string
    try {
      if (storeUrl !== undefined && storeUrl.trim() !== '') {
        source = 'store'
        await mkdir(directory, { mode: 0o700 })
        created = true
        const downloadSession = createStoreSession()
        try {
          await readyStore?.(downloadSession)
          assertUsable()
          const verifiedId = await stageStoreExtension(storeUrl, directory, downloadSession)
          manifest = await readExtensionManifest(directory)
          if (!manifest.key || extensionIdFromKey(manifest.key) !== verifiedId) throw new ExtensionError('扩展公钥与商店 ID 校验失败')
          expectedId = verifiedId
        } finally {
          try { await downloadSession.closeAllConnections() } catch { /* 忽略关闭错误 */ }
          try { await downloadSession.clearStorageData() } catch { /* 忽略清理错误 */ }
        }
        sourceLabel = `扩展商店（${expectedId}）`
        if (expectedId && entries.has(expectedId)) throw new ExtensionError('该扩展已安装')
      } else {
        source = 'local'
        const options: Electron.OpenDialogOptions = { title: '选择已解压的扩展目录', properties: ['openDirectory'] }
        const picked = owner.isDestroyed() ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(owner, options)
        if (picked.canceled || !picked.filePaths[0]) return snapshot()
        await mkdir(directory, { mode: 0o700 })
        created = true
        await snapshotLocalDirectory(picked.filePaths[0], directory)
        manifest = await readExtensionManifest(directory)
        expectedId = manifest.key ? extensionIdFromKey(manifest.key) : undefined
        sourceLabel = `本地目录（${picked.filePaths[0]}）`
        if (expectedId && entries.has(expectedId)) throw new ExtensionError('该扩展已安装')
      }
      const digest: SnapshotDigest = await digestDirectory(directory)
      if (manifest!.permissions.length > MAX_PERMISSIONS || manifest!.permissions.reduce((sum, p) => sum + p.length, 0) > MAX_PERMISSIONS_DISPLAY
        || manifest!.permissions.some((p) => p.length > MAX_PERMISSION_LENGTH)) throw new ExtensionError('扩展权限超出上限，已拒绝安装')
      if (!(await confirmInstall(sourceLabel!, manifest!))) {
        await removePrivateDirectory(extRoot, dirName)
        created = false
        return snapshot()
      }
      assertUsable()
      await verifySnapshot(directory, digest)
      if (disposed) throw new ExtensionError('浏览器扩展管理器已关闭')
      let loaded: Electron.Extension
      try { loaded = await session.extensions.loadExtension(directory, { allowFileAccess: false }) } catch (error) {
        throw new ExtensionError(`扩展加载失败：${errorText(error, '未知错误')}`)
      }
      if (disposed) { removeLoaded(loaded.id); throw new ExtensionError('浏览器扩展管理器已关闭') }
      if (expectedId && loaded.id !== expectedId) { removeLoaded(loaded.id); throw new ExtensionError('扩展 ID 校验失败') }
      if (entries.has(loaded.id)) throw new ExtensionError('该扩展已安装')
      const record: ExtensionRecord = {
        id: loaded.id, name: manifest!.name, version: manifest!.version, enabled: true,
        permissions: manifest!.permissions, source, popup: manifest!.popupPath !== null,
        dir: dirName, digest, popupPath: manifest!.popupPath,
      }
      entries.set(record.id, { record, loaded: true })
      try { await saveRegistry() } catch (error) {
        entries.delete(record.id)
        removeLoaded(record.id)
        throw new ExtensionError(`保存扩展清单失败：${errorText(error, '未知错误')}`)
      }
      created = false
      return snapshot()
    } catch (error) {
      if (created) await removePrivateDirectory(extRoot, dirName).catch(() => undefined)
      throw normalizeError(error)
    }
  }
  async function importDirectories(items: Array<{ id: string; version: string; directory: string }>) {
    await start()
    return serialize(async () => {
      assertUsable()
      await mkdir(extRoot, { recursive: true, mode: 0o700 })
      let installed = 0
      let skipped = 0
      const errors: string[] = []
      for (const item of items) {
        if (entries.size >= 50) {
          skipped += 1
          continue
        }
        const dirName = randomUUID()
        const directory = privateDirectory(extRoot, dirName)
        let created = false
        try {
          await mkdir(directory, { mode: 0o700 })
          created = true
          await snapshotLocalDirectory(item.directory, directory)
          const manifest = await readExtensionManifest(directory)
          const expectedId = manifest.key ? extensionIdFromKey(manifest.key) : undefined
          if (expectedId && entries.has(expectedId)) {
            skipped += 1
            await removePrivateDirectory(extRoot, dirName)
            created = false
            continue
          }
          const digest: SnapshotDigest = await digestDirectory(directory)
          if (
            manifest.permissions.length > MAX_PERMISSIONS ||
            manifest.permissions.reduce((sum, permission) => sum + permission.length, 0) > MAX_PERMISSIONS_DISPLAY ||
            manifest.permissions.some((permission) => permission.length > MAX_PERMISSION_LENGTH)
          ) {
            skipped += 1
            await removePrivateDirectory(extRoot, dirName)
            created = false
            continue
          }
          if (!(await confirmInstall(`其他浏览器配置（${item.id} ${item.version}）`, manifest))) {
            skipped += 1
            await removePrivateDirectory(extRoot, dirName)
            created = false
            continue
          }
          assertUsable()
          await verifySnapshot(directory, digest)
          if (disposed) throw new ExtensionError('浏览器扩展管理器已关闭')
          let loaded: Electron.Extension
          try {
            loaded = await session.extensions.loadExtension(directory, { allowFileAccess: false })
          } catch (error) {
            throw new ExtensionError(`扩展加载失败：${errorText(error, '未知错误')}`)
          }
          if (disposed) { removeLoaded(loaded.id); throw new ExtensionError('浏览器扩展管理器已关闭') }
          if (expectedId && loaded.id !== expectedId) { removeLoaded(loaded.id); throw new ExtensionError('扩展 ID 校验失败') }
          if (entries.has(loaded.id)) {
            removeLoaded(loaded.id)
            skipped += 1
            await removePrivateDirectory(extRoot, dirName)
            created = false
            continue
          }
          const record: ExtensionRecord = {
            id: loaded.id, name: manifest.name, version: manifest.version, enabled: true,
            permissions: manifest.permissions, source: 'imported', popup: manifest.popupPath !== null,
            dir: dirName, digest, popupPath: manifest.popupPath,
          }
          entries.set(record.id, { record, loaded: true })
          try {
            await saveRegistry()
          } catch (error) {
            entries.delete(record.id)
            removeLoaded(record.id)
            throw new ExtensionError(`保存扩展清单失败：${errorText(error, '未知错误')}`)
          }
          created = false
          installed += 1
        } catch (error) {
          if (created) await removePrivateDirectory(extRoot, dirName).catch(() => undefined)
          errors.push(`${cleanText(item.id, 64)}：${errorText(error, '扩展导入失败')}`)
        }
      }
      return { installed, skipped, errors }
    })
  }
  function popupUrl(id: string, popupPath: string): string | undefined {
    try {
      const url = new URL(popupPath, `chrome-extension://${id}/`)
      return isOwnExtensionUrl(id, url.href) ? url.href : undefined
    } catch { return undefined }
  }
  function closePopup(id: string): void {
    const popup = popups.get(id)
    if (popup && !popup.isDestroyed()) popup.close()
    popups.delete(id)
  }
  function openPopup(entry: Entry): void {
    const record = entry.record
    if (!entry.loaded || !record.enabled) throw new ExtensionError('请先启用该扩展')
    if (!record.popup || !record.popupPath) throw new ExtensionError('该扩展没有弹出页面')
    const url = popupUrl(record.id, record.popupPath)
    if (!url) throw new ExtensionError('扩展弹出页面地址无效')
    const previous = popups.get(record.id)
    if (previous && !previous.isDestroyed()) previous.close()
    const popup = new BrowserWindow({
      parent: owner.isDestroyed() ? undefined : owner,
      width: 420, height: 600, minWidth: 320, minHeight: 240, show: true, autoHideMenuBar: true,
      title: cleanText(record.name, 256) || '扩展',
      webPreferences: {
        session, sandbox: true, contextIsolation: true, nodeIntegration: false,
        nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, webSecurity: true,
        allowRunningInsecureContent: false, webviewTag: false, plugins: false,
        devTools: false, disableDialogs: true, navigateOnDragDrop: false, spellcheck: false,
      },
    })
    const wc = popup.webContents
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-navigate', (event, next) => { if (!isOwnExtensionUrl(record.id, next)) event.preventDefault() })
    wc.on('will-redirect', (event, next) => { if (!isOwnExtensionUrl(record.id, next)) event.preventDefault() })
    wc.on('will-attach-webview', (event) => event.preventDefault())
    popup.on('closed', () => { if (popups.get(record.id) === popup) popups.delete(record.id) })
    popups.set(record.id, popup)
    void popup.loadURL(url).catch(() => { if (!popup.isDestroyed()) popup.destroy() })
  }
  async function manage(id: string, action: Action): Promise<ExtensionList> {
    assertUsable()
    const entry = entries.get(id)
    if (!entry) throw new ExtensionError('未找到该扩展')
    const record = entry.record
    const directory = privateDirectory(extRoot, record.dir)
    if (action === 'enable') {
      if (!record.enabled || !entry.loaded) {
        try {
          await verifySnapshot(directory, record.digest)
          let loaded: Electron.Extension
          try { loaded = await session.extensions.loadExtension(directory, { allowFileAccess: false }) } catch (error) {
            throw new ExtensionError(`启用失败：${errorText(error, '未知错误')}`)
          }
          if (disposed) { removeLoaded(loaded.id); entry.loaded = false; throw new ExtensionError('浏览器扩展管理器已关闭') }
          if (loaded.id !== record.id) {
            if (!entries.has(loaded.id)) removeLoaded(loaded.id)
            throw new ExtensionError('扩展 ID 校验失败')
          }
          if (disposed) { removeLoaded(loaded.id); entry.loaded = false; throw new ExtensionError('浏览器扩展管理器已关闭') }
          record.enabled = true
          entry.loaded = true
          delete record.error
        } catch (error) {
          if (disposed) { removeLoaded(record.id); entry.loaded = false; throw normalizeError(error) }
          if (!disposed) {
            record.error = errorText(error, '启用失败')
            await saveRegistry().catch(() => undefined)
          }
          throw normalizeError(error)
        }
        if (disposed) { removeLoaded(record.id); entry.loaded = false; throw new ExtensionError('浏览器扩展管理器已关闭') }
        await saveRegistry()
      }
      return snapshot()
    }
    if (action === 'disable') {
      closePopup(record.id)
      removeLoaded(record.id)
      if (session.extensions.getExtension(record.id)) throw new ExtensionError('停用扩展失败：扩展仍处于加载状态，请关闭相关页面后重试')
      entry.loaded = false; record.enabled = false
      delete record.error
      await saveRegistry()
      return snapshot()
    }
    if (action === 'remove') {
      closePopup(record.id)
      removeLoaded(record.id)
      if (session.extensions.getExtension(record.id)) throw new ExtensionError('卸载扩展失败：扩展仍处于加载状态，请关闭相关页面后重试')
      entry.loaded = false
      entries.delete(record.id)
      await saveRegistry()
      try { await removePrivateDirectory(extRoot, record.dir) } catch (error) { throw new ExtensionError(`删除扩展文件失败：${errorText(error, '未知错误')}`) }
      return snapshot()
    }
    openPopup(entry)
    return snapshot()
  }
  function command(input: SidebarBrowserCommand): Promise<ExtensionList> {
    return (async () => {
      try { await start() } catch (error) {
        // 启动失败只影响扩展自身，不阻塞正常网页；管理操作继续执行。
        if (disposed) throw normalizeError(error)
        if (input.op === 'extensions') return snapshot()
      }
      return serialize(async () => {
        assertUsable()
        try {
          if (input.op === 'extensions') return snapshot()
          if (input.op === 'installExtension') return await install(input.storeUrl)
          if (input.op === 'manageExtension') return await manage(input.extensionId, input.action)
          return snapshot()
        } catch (error) { throw normalizeError(error) }
      })
    })()
  }
  function owns(url: string): boolean {
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'chrome-extension:' || !parsed.hostname) return false
      const entry = entries.get(parsed.hostname)
      return !!entry && entry.record.enabled && entry.loaded && isOwnExtensionUrl(entry.record.id, url)
    } catch { return false }
  }
  // 等待当前排队的操作结束后清理已加载扩展，再交由同 scope 的新实例接手。
  function dispose(): Promise<void> {
    if (disposed) return cleanup
    disposed = true
    try { owner.off('closed', dispose) } catch { /* 窗口已销毁 */ }
    for (const popup of popups.values()) { if (!popup.isDestroyed()) popup.destroy() }
    popups.clear()
    for (const entry of entries.values()) removeLoaded(entry.record.id)
    cleanup = serialize(async () => {
      try {
        for (const entry of entries.values()) { removeLoaded(entry.record.id); entry.loaded = false }
        entries.clear()
      } finally {
        release()
        if (activeScopes.get(scope) === tail) {
          void tail.then(() => { if (activeScopes.get(scope) === tail) activeScopes.delete(scope) })
        }
      }
    }).catch(() => undefined)
    return cleanup
  }
  let cleanup: Promise<void> = Promise.resolve()
  owner.on('closed', dispose)
  return { start, command, owns, dispose, importDirectories }
}
