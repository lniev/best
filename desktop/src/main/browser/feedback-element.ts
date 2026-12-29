// 复用 Orca feedback-element 思路，MIT 协议见 desktop/third-party/orca-LICENSE.txt。
export type FeedbackResult = { selector: string; description: string; url: string; image?: string; matched: boolean }
const BLOCKED = 'input,textarea,select,iframe,option,script,style,noscript,hidden,[hidden],[type="password"],[contenteditable="true"],[autocomplete="cc-number"],[autocomplete="cc-csc"],[autocomplete="one-time-code"],[data-private],input[type="password"],input[type="hidden"],input[type="email"],input[type="tel"],input[type="credit-card"],input[type="cc"]'
const SENSITIVE = 'pass(word|code|phrase)|secret|token|cookie|auth|login|account|email|mail|phone|tel|otp|pin|cvv|cvc|card|credit|ssn|身份证|密码|账号|手机号|银行卡|验证码'
const STYLES = ['color', 'background-color', 'font-size', 'font-weight', 'line-height', 'padding', 'margin', 'border-radius', 'text-align', 'border'] as const
type ProbeOut = { selector: string; description: string; url: string; matched: boolean; rect: [number, number, number, number] } | null

/** 隔离世界 1003 主文档内定位可见非敏感元素，生成稳定短选择器、中文描述与 expected 命中。 */
function probe(a: { isCss: boolean; arg: unknown; url: string; expected: string; blocked: string; p: string; styles: readonly string[] }) {
  const P = new RegExp(a.p, 'i'), blocked = a.blocked, STYLES = a.styles as readonly string[]
  const txt = (e: Element) => ((e as HTMLElement).innerText || e.textContent || '').replace(/\s+/g, ' ').trim()
  const style = (e: Element) => getComputedStyle(e)
  const sens = (e: Element): boolean => {
    // 仅检查元素自身及敏感属性，避免祖先（如 body）附带文本或通用类名导致误拒。
    const attrs = ['id', 'name', 'class', 'autocomplete', 'placeholder', 'aria-label', 'title']
    const hints = attrs.map(k => e.getAttribute(k) || '').concat(
      Array.from(e.attributes).filter(x => x.name.startsWith('data-')).map(x => x.value))
    if (P.test(hints.join(' '))) return true
    const t = txt(e)
    return !!t && (/\S+@\S+\.\S+/.test(t) || /1[3-9]\d{9}/.test(t) || /\b\d{16,19}\b/.test(t))
  }
  const visible = (e: Element): boolean => {
    const r = e.getBoundingClientRect()
    if (r.width < 1 || r.height < 1 || r.right < 0 || r.bottom < 0 || r.left > innerWidth || r.top > innerHeight) return false
    const s = style(e)
    if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false
    if (e.matches(blocked) || e.closest('iframe') || e.closest('[data-private]')) return false
    if (e.querySelector('input,textarea,iframe')) return false
    if ((e as HTMLElement).isContentEditable) return false
    const role = (e.getAttribute('role') || '').toLowerCase()
    return role !== 'password' && !(role === 'textbox' && sens(e)) && !sens(e)
  }
  const safeText = (e: Element): string => {
    const t = txt(e)
    if (!t || sens(e)) return ''
    if (document.title === t || /@|1[3-9]\d{9}|\b\d{16,19}\b|[密码账号验证码手机号身份证]/.test(t)) return ''
    for (const n of ['aria-label', 'title', 'placeholder']) if (P.test(e.getAttribute(n) || '')) return ''
    return t.slice(0, 200)
  }
  const redact = (s: string) => s.replace(/\S+@\S+\.\S+/g, '[已隐去]').replace(/\b\d{6,19}\b/g, '[已隐去]')
    .replace(/(?:密码|账号|手机号|验证码|银行卡|身份证)\s*[:：]?\s*\S+/g, '[已隐去]')
  const visibleText = (e: Element): string => {
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT), chunks: string[] = []
    let n: Node | null, total = 0
    while ((n = w.nextNode()) && total < 4000) {
      const p = n.parentElement
      if (!p || p.closest('script,style,noscript,[hidden],[aria-hidden="true"]')) continue
      const s = style(p)
      if (s.display === 'none' || s.visibility === 'hidden') continue
      const v = n.textContent || ''
      if (v.trim()) { chunks.push(v); total += v.length }
    }
    return chunks.join(' ').replace(/\s+/g, ' ').trim().toLowerCase()
  }
  const uniq = (sel: string) => { try { return document.querySelectorAll(sel).length === 1 } catch { return false } }
  const selector = (e: Element): string => {
    const id = e.getAttribute('id')
    if (id && /^[A-Za-z][\w-]{0,60}$/.test(id) && !P.test(id) && uniq('#' + id)) return '#' + id
    for (const k of ['data-testid', 'data-test', 'data-cy', 'aria-label', 'name']) {
      const v = e.getAttribute(k)
      if (v && !P.test(v) && /^[\w-]{1,60}$/.test(v) && uniq(`[${k}="${v}"]`)) return `[${k}="${v}"]`
    }
    const parts: string[] = []
    let cur: Element | null = e
    for (let d = 0; cur && cur.nodeType === 1 && d < 4; d++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase()
      if (tag === 'body' || tag === 'html') { parts.unshift(tag); break }
      let part = tag
      const parent = cur.parentElement
      if (parent) {
        const same = Array.from(parent.children).filter(c => c.tagName === cur!.tagName)
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(cur) + 1})`
      }
      parts.unshift(part)
      const sel = parts.join(' > ')
      if (uniq(sel)) return sel
    }
    return parts.join(' > ') || 'body'
  }
  let el: Element | null = null
  if (typeof a.arg === 'string') { try { el = document.querySelector(a.arg) } catch { el = null } }
  else if (a.arg && typeof a.arg === 'object') { const p = a.arg as { x: number; y: number }; el = document.elementFromPoint(p.x, p.y) }
  if (!el || !visible(el) || sens(el)) return null
  const sel = selector(el)
  if (!sel || P.test(sel)) return null
  const r = el.getBoundingClientRect(), cs = style(el), styles: string[] = []
  for (const k of STYLES) { const v = cs.getPropertyValue(k); if (v) styles.push(`${k}:${v.slice(0, 60)}`) }
  const tag = el.tagName.toLowerCase(), label = safeText(el)
  const desc = `标签 ${tag}，文本 ${JSON.stringify(redact(label))}，位置 (${Math.round(r.left)},${Math.round(r.top)}) ${Math.round(r.width)}x${Math.round(r.height)}，样式 ${styles.join('; ')}`
  const exp = String(a.expected || '').toLowerCase()
  const matched = !!exp && visibleText(el).includes(exp)
  const x0 = Math.max(0, r.left), y0 = Math.max(0, r.top)
  const x1 = Math.min(innerWidth, r.right), y1 = Math.min(innerHeight, r.bottom)
  const rect: [number, number, number, number] = [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)]
  return { selector: sel, description: desc.slice(0, 600), url: a.url, matched, rect }
}

/** 主文档安全定位元素并尝试截图；页面切换或导航期间丢弃旧结果。 */
export async function measure(
  wc: Electron.WebContents,
  target: string | { x: number; y: number },
  expected = ''
): Promise<FeedbackResult> {
  const url = wc.getURL(), origin = safeUrl(url), frame = wc.mainFrame
  const empty: FeedbackResult = { selector: '', description: '', url: origin, matched: false }
  const isCss = typeof target === 'string', arg = isCss ? target : { x: target.x, y: target.y }
  const stable = () => !wc.isDestroyed() && wc.mainFrame === frame && wc.getURL() === url && safeUrl(url) === origin
  const argJson = JSON.stringify({ isCss, arg, url: origin, expected, blocked: BLOCKED, p: SENSITIVE, styles: STYLES })
  const code = `(${probe.toString()})(${argJson})`
  let out: ProbeOut = null
  try {
    const timer = new Promise<null>(r => setTimeout(() => r(null), 3000))
    out = await Promise.race([wc.executeJavaScriptInIsolatedWorld(1003, [{ code }], false) as Promise<ProbeOut>, timer])
  } catch { return empty }
  if (!out || !stable() || wc.isLoading()) return empty
  const res: FeedbackResult = { selector: out.selector, description: out.description, url: origin, matched: out.matched }
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
  // 检查选区是否有效、非空白（避免截到空白页）。
  const usable = (i: Electron.NativeImage | null | undefined) => !!i && !i.isEmpty() && i.getSize().width > 0 && i.getSize().height > 0
  const nonBlank = (i: Electron.NativeImage): boolean => {
    try {
      const bmp = i.toBitmap()
      if (bmp.length < 4) return false
      // 稀疏采样（约 64 点），只看是否出现非纯黑/纯白的像素，避免整页空白图。
      const total = Math.floor(bmp.length / 4)
      const step = Math.max(1, Math.floor(total / 64))
      for (let n = 0; n < total; n += step) {
        const k = n * 4, r = bmp[k], g = bmp[k + 1], b = bmp[k + 2]
        if (!((r === 0 && g === 0 && b === 0) || (r === 255 && g === 255 && b === 255))) return true
      }
      return false
    } catch { return false }
  }
  try {
    const z = wc.getZoomFactor() || 1, [x, y, w, h] = out.rect
    if (w <= 0 || h <= 0) return res
    const rect = { x: Math.max(0, Math.floor(x * z)), y: Math.max(0, Math.floor(y * z)), width: Math.max(1, Math.ceil(w * z)), height: Math.max(1, Math.ceil(h * z)) }
    if (!stable() || wc.isLoading()) return res
    let img: Electron.NativeImage | null = null
    const take = async (r: { x: number; y: number; width: number; height: number }) => {
      try {
        const i = await wc.capturePage(r)
        return usable(i) && nonBlank(i) ? i : null
      } catch { return null }
    }
    img = await take(rect)
    if (!stable() || wc.isLoading()) { img = null; return res }
    if (!img) {
      // 局部捕获偶发 UnknownVizError，等待 80ms 后重试一次局部捕获。
      await sleep(80)
      if (!stable() || wc.isLoading()) return res
      img = await take(rect)
      if (!stable() || wc.isLoading()) { img = null; return res }
    }
    if (!img) {
      // 局部捕获仍失败：整页捕获后仅在主进程裁剪选区，原始整图不返回、不缓存、不记录、不落盘。
      let full: Electron.NativeImage | null = null
      try { full = await wc.capturePage() } catch { full = null }
      if (!full || !stable() || wc.isLoading()) { full = null; return res }
      if (usable(full)) {
        const size = full.getSize()
        // rect 已按 zoom 换算为图片像素；整页捕获直接按 rect 夹到图片边界内，不再二次缩放。
        const cx = Math.max(0, Math.min(size.width, Math.floor(rect.x))), cy = Math.max(0, Math.min(size.height, Math.floor(rect.y)))
        const cw = Math.min(size.width - cx, Math.ceil(rect.x + rect.width) - cx), ch = Math.min(size.height - cy, Math.ceil(rect.y + rect.height) - cy)
        if (cw > 0 && ch > 0) {
          try {
            const cropped = full.crop({ x: cx, y: cy, width: cw, height: ch })
            if (usable(cropped) && nonBlank(cropped)) img = cropped
          } catch { img = null }
        }
      }
      full = null
    }
    if (!img || !stable() || wc.isLoading()) { img = null; return res }
    for (let q = 70, i = 0; i < 4; i++, q = Math.max(30, q - 15)) {
      const jpg = img.toJPEG(q)
      if (!jpg.length) continue
      const data = `data:image/jpeg;base64,${jpg.toString('base64')}`
      if (data.length < 2.5 * 1024 * 1024) { res.image = data; break }
    }
  } catch { res.image = undefined /* 截图失败可省略 image */ }
  return res
}
function safeUrl(url: string): string {
  if (!url) return ''
  try { const u = new URL(url); return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin + u.pathname : '' } catch { return '' }
}
