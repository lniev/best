// Store staging: parse input, download through the given Session, verify CRX3, unpack safely.
// Input parsing, host allowlists and download limits follow Orca MIT (desktop/third-party/orca-LICENSE.txt):
// src/shared/browser/extensions/browser-extension-webstore.ts,
// src/main/browser/extensions/web-store/browser-extension-webstore-download.ts.
import { net, type ClientRequest } from 'electron'
import { readFile, writeFile } from 'node:fs/promises'
import { readBrowserExtensionArchive, writeBrowserExtensionArchive } from './archive'
import { verifyCrx3 } from './crx'
import { resolveInsideExtensionDirectory } from './manifest'

const MAX_CRX_BYTES = 256 * 1024 * 1024
const MAX_REDIRECTS = 20
const STALL_TIMEOUT_MS = 30_000
const CRX_ENDPOINT = 'https://clients2.google.com/service/update2/crx'
const CRX_HOST_SUFFIXES = ['google.com', 'googleusercontent.com', 'googleapis.com', 'gvt1.com']
const STORE_HOSTS = new Set(['chromewebstore.google.com', 'chrome.google.com'])
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const fail = (text: string): Error => new Error(`扩展商店暂存失败：${text}`)

/** 严格只接受官方商店 https 详情链接（含旧域名）或 32 位扩展 ID，不接受裸主机补全。 */
function parseStoreExtensionId(input: string): string {
  const trimmed = input.trim()
  if (EXTENSION_ID_PATTERN.test(trimmed)) return trimmed
  if (!/^https:\/\//i.test(trimmed)) throw fail('仅支持官方商店的 https 详情链接或扩展 ID')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw fail('商店链接格式无效')
  }
  if (
    url.protocol !== 'https:' || url.username || url.password || url.port ||
    !STORE_HOSTS.has(url.hostname)
  ) {
    throw fail('仅支持官方商店的 https 详情链接')
  }
  const segments = url.pathname.split('/').filter(Boolean)
  const detailIndex = segments.indexOf('detail')
  if (detailIndex === -1) throw fail('商店链接缺少扩展详情路径')
  const id = segments
    .slice(detailIndex + 1)
    .map((segment) => segment.toLowerCase())
    .findLast((segment) => EXTENSION_ID_PATTERN.test(segment))
  if (!id) throw fail('商店链接中没有合法的扩展 ID')
  return id
}

function isAllowedCrxUrl(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl)
    return (
      url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      CRX_HOST_SUFFIXES.some((suffix) => url.hostname === suffix || url.hostname.endsWith(`.${suffix}`))
    )
  } catch {
    return false
  }
}

/** 固定官方 update2/crx 地址；查询参数与 Orca chromeWebStoreCrxUrl 保持一致。 */
function crxRequestUrl(extensionId: string): string {
  const url = new URL(CRX_ENDPOINT)
  url.searchParams.set('response', 'redirect')
  url.searchParams.set('acceptformat', 'crx3')
  url.searchParams.set('prodversion', process.versions.chrome)
  url.searchParams.set('x', new URLSearchParams({ id: extensionId, installsource: 'ondemand', uc: '' }).toString())
  return url.toString()
}

type HopResult = { kind: 'redirect'; next: string } | { kind: 'done'; bytes: Buffer }

/** 单跳 GET：manual 重定向、不带 Cookie/凭据、空闲超时与大小上限。3xx 一律交回调用方逐跳重发。 */
function requestHop(url: string, session: Electron.Session): Promise<HopResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let request: ClientRequest | null = null
    const clearTimer = (): void => {
      if (timer !== null) clearTimeout(timer)
      timer = null
    }
    const abortWith = (error: Error): void => {
      if (settled) return
      settled = true
      clearTimer()
      try { request?.abort() } catch { /* 忽略中止错误 */ }
      reject(error)
    }
    const settle = (value: HopResult): void => {
      if (settled) return
      settled = true
      clearTimer()
      if (value.kind === 'redirect') {
        try { request?.abort() } catch { /* 忽略中止错误 */ }
      }
      resolve(value)
    }
    const arm = (): void => {
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => abortWith(fail('下载超时')), STALL_TIMEOUT_MS)
    }
    arm()
    try {
      request = net.request({
        method: 'GET',
        url,
        session,
        redirect: 'manual',
        credentials: 'omit',
        useSessionCookies: false,
        headers: { Accept: 'application/x-chromium-extension' },
      })
    } catch {
      abortWith(fail('无法发起下载'))
      return
    }
    // manual 模式下不调用 followRedirect：3xx 时 Chromium 会发 redirect 事件，由这里取出下一跳。
    request.on('redirect', (statusCode, _method, redirectUrl) => {
      const next = redirectUrl || ''
      if (!REDIRECT_STATUSES.has(statusCode) || !next) {
        abortWith(fail('重定向响应异常'))
        return
      }
      settle({ kind: 'redirect', next })
    })
    request.on('error', (error) => abortWith(fail(`下载失败：${error?.message ?? '网络错误'}`)))
    request.on('abort', () => abortWith(fail('下载已取消')))
    request.on('response', (incoming) => {
      if (settled) return
      arm()
      const status = incoming.statusCode ?? 0
      if (REDIRECT_STATUSES.has(status)) {
        const header = incoming.headers.location
        const location = Array.isArray(header) ? header[0] : header
        if (!location) {
          abortWith(fail('重定向响应缺少地址'))
          return
        }
        settle({ kind: 'redirect', next: new URL(location, url).href })
        return
      }
      if (status < 200 || status >= 300) {
        abortWith(fail(`商店返回状态 ${status}，无法下载该扩展`))
        return
      }
      const declaredHeader = incoming.headers['content-length']
      const declared = typeof declaredHeader === 'string' ? Number(declaredHeader) : Number.NaN
      if (Number.isFinite(declared) && declared > MAX_CRX_BYTES) {
        abortWith(fail('扩展包超过大小上限'))
        return
      }
      const chunks: Buffer[] = []
      let total = 0
      incoming.on('data', (chunk: Buffer) => {
        if (settled) return
        total += chunk.byteLength
        if (total > MAX_CRX_BYTES) {
          abortWith(fail('扩展包超过大小上限'))
          return
        }
        chunks.push(chunk)
        arm()
      })
      incoming.on('end', () => {
        if (settled) return
        const bytes = Buffer.concat(chunks)
        if (bytes.length === 0) {
          abortWith(fail('商店未返回该扩展的下载内容'))
          return
        }
        settle({ kind: 'done', bytes })
      })
      incoming.on('error', (error) => abortWith(fail(`下载中断：${error?.message ?? '网络错误'}`)))
      incoming.on('aborted', () => abortWith(fail('下载中断')))
    })
    request.end()
  })
}

async function downloadCrx(startUrl: string, session: Electron.Session): Promise<Buffer> {
  let url = startUrl
  for (let hop = 0; ; hop += 1) {
    if (!isAllowedCrxUrl(url)) throw fail('重定向离开官方商店允许的域名')
    let result: HopResult
    try {
      result = await requestHop(url, session)
    } catch (error) {
      throw error instanceof Error ? error : fail('下载失败')
    }
    if (result.kind === 'done') return result.bytes
    if (hop >= MAX_REDIRECTS) throw fail('重定向次数过多')
    let next: string
    try {
      next = new URL(result.next, url).href
    } catch {
      throw fail('重定向地址无效')
    }
    if (!isAllowedCrxUrl(next)) throw fail('重定向离开官方商店允许的域名')
    url = next
  }
}

async function writeManifestKey(directory: string, publicKey: Buffer): Promise<void> {
  const manifestPath = resolveInsideExtensionDirectory(directory, 'manifest.json')
  if (!manifestPath) throw fail('扩展包缺少合法的 manifest.json')
  let manifest: unknown
  try {
    manifest = JSON.parse((await readFile(manifestPath, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    throw fail('扩展包中的 manifest.json 无法解析')
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw fail('扩展包中的 manifest.json 格式不正确')
  }
  const record = manifest as Record<string, unknown>
  record.key = publicKey.toString('base64')
  await writeFile(manifestPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

/** 校验输入与下载、核验 CRX3（含开发者签名与商店发布者证明），安全解压到 directory 并写入 manifest.key。 */
export async function stageStoreExtension(
  input: string,
  directory: string,
  session: Electron.Session
): Promise<string> {
  const extensionId = parseStoreExtensionId(input)
  if (!session) {
    throw fail('缺少可用的 Electron 会话')
  }
  const bytes = await downloadCrx(crxRequestUrl(extensionId), session)
  let verified
  try {
    verified = verifyCrx3(bytes, { expectedExtensionId: extensionId, requirePublisherProof: true })
  } catch (error) {
    throw fail(`扩展包校验失败：${error instanceof Error ? error.message : '校验错误'}`)
  }
  const entries = await readBrowserExtensionArchive(verified.archive)
  await writeBrowserExtensionArchive(entries, directory)
  await writeManifestKey(directory, verified.publicKey)
  return verified.extensionId
}
