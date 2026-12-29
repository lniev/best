import type { WebContents } from 'electron'

export type PageAction =
  | { op: 'read' }
  | { op: 'connected'; token: string; ref: string }
  | { op: 'checkFields'; token: string; fields: {ref:string;label:string;text:string}[]; button?:string; submitLabel?:string }
  | { op: 'target'; token: string; ref?: string; x?: number; y?: number; intent: string; text?: string }
  | { op: 'upload'; token: string; ref: string; name: string; type: string; data: string }
  | { op: 'verify'; token: string; phrase: string }
  | { op: 'click'; token: string; ref: string; compact?:boolean }
  | { op: 'fill'; token: string; ref: string; value: string; compact?:boolean }
  | { op: 'inspect'; token: string; ref: string }
  | { op: 'scroll'; token: string; delta: number }
  | { op: 'wait'; token: string; phrase: string; timeout: number }

export type PageElement = {
  ref: string
  kind: 'click' | 'fill' | 'select' | 'upload' | 'download' | 'drag'
  label: string
  /** Real element kind and page-level signals used to decide whether a plain action needs approval. */
  meta?: PageElementMeta
}
export type PageElementMeta = {
  tag: string
  type: string
  role: string
  form: boolean
  text: string
  plain: boolean
}
export type PageInspect = {
  ref: string
  label: string
  tag: string
  type: string
  role: string
  rect: { x: number; y: number; width: number; height: number }
  style: {
    display: string
    visibility: string
    opacity: string
    color: string
    backgroundColor: string
    borderColor: string
    fontSize: string
    fontWeight: string
    fontFamily: string
    textAlign: string
    cursor: string
  }
  visible: boolean
}
export type PageScroll = { x: number; y: number; delta: number; atTop: boolean; atBottom: boolean }
export type PageSnapshot = {
  token: string
  url: string
  title: string
  text: string
  elements: PageElement[]
}
export type PageResult =
  | { ok: true; point?: { x: number; y: number; width: number; height: number; href?: string }; found?: boolean; snapshot?: PageSnapshot; inspect?: PageInspect; scroll?: PageScroll }
  | { ok: false; reason: string }

// Element ref/snapshot approach adapted from Orca 1.4.214
// src/main/browser/agent-browser/commands/agent-browser-element-commands.ts (MIT,
// desktop/third-party/orca-LICENSE.txt). Only DOM operations in the isolated
// world are used; there is no page-world bridge, eval or CDP channel.
export function pageExpression(action: PageAction) {
  return `(${pageAgent.toString()})(${JSON.stringify(action)})`
}

export async function runPageAction(wc: WebContents, action: PageAction): Promise<PageResult> {
  const code = pageExpression(action)
  const result: unknown = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }], false)
  if (!result || typeof result !== 'object') return { ok: false, reason: '页面未返回有效结果。' }
  const value = result as PageResult
  if (value.ok === false && typeof value.reason === 'string') return { ok: false, reason: value.reason }
  if (value.ok === true) return value
  return { ok: false, reason: '页面未返回有效结果。' }
}

async function pageAgent(action: PageAction): Promise<PageResult> {
  const KEY = '__bestBrowserControlV1'
  const SENSITIVE =
    /password|passcode|passphrase|secret|credential|token|otp\b|api[-_ ]?key|one[-_ ]?time|security[-_ ]?code|credit[-_ ]?card|cvv|cvc|card[-_ ]?number|iban|routing[-_ ]?number|payment|billing|bank[-_ ]?account|密码|口令|验证码|密钥|私钥|凭证|银行卡|信用卡|支付|付款|转账|身份证|账号/i
  const TOKENISH = /Bearer\s|-----BEGIN|(?:\d[ -]?){13,19}|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i
  const ATTRS = ['id', 'class', 'name', 'aria-label', 'placeholder', 'title', 'autocomplete', 'type', 'role', 'data-testid', 'for']
  const BLOCKED = '[hidden],[inert],[aria-hidden="true"],[contenteditable],[data-sensitive],[data-private]'
  const TEXT_SKIP =
    'script,style,noscript,template,iframe,object,embed,canvas,audio,video,svg,select,textarea,input,option,[hidden],[inert],[aria-hidden="true"],[contenteditable],[data-sensitive],[data-private]'
  const ELEMENT_SELECTOR =
    'a[href],button,input,textarea,select,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[role=tab],[role=option],[role=combobox],[role=switch],[role=slider],[role=treeitem],[draggable=true],canvas,input[type=range]'

  const global = globalThis as unknown as Record<string, { state?: { token: string; url: string; doc: Document; refs: Map<string, Element> } }>
  const store = global[KEY] || (global[KEY] = {})

  function clean(value: string, limit: number) {
    return value
      .replace(/[\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit)
  }

  function attrSignature(el: Element) {
    let value = ''
    for (const name of ATTRS) {
      const attr = el.getAttribute(name)
      if (attr) value += ' ' + attr
    }
    return value
  }

  function safeContext(el: Element) {
    for (let node: Element | null = el; node && node !== document.documentElement; node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null) {
      if (node.matches(BLOCKED) || SENSITIVE.test(attrSignature(node))) return false
    }
    if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.labels) {
      for (const label of el.labels) if (SENSITIVE.test(label.textContent || '')) return false
    }
    return true
  }

  function visible(el: Element) {
    if (!(el instanceof HTMLElement) || el.hidden) return false
    if (typeof el.checkVisibility === 'function' && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const style = getComputedStyle(el)
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      Number(style.opacity) < 0.5 ||
      style.clipPath !== 'none' ||
      style.filter !== 'none'
    )
      return false
    const security = style.getPropertyValue('-webkit-text-security')
    if (security && security !== 'none') return false
    const rect = el.getBoundingClientRect()
    return rect.width >= 1 && rect.height >= 1
  }

  function fillable(el: Element) {
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return false
    if (el.disabled || el.readOnly) return false
    if (el instanceof HTMLInputElement) {
      const type = (el.type || 'text').toLowerCase()
      if (!['text', 'search', 'email', 'tel', 'url', 'date', 'time', 'month', 'number', 'datetime-local'].includes(type)) return false
    }
    const autocomplete = (el.getAttribute('autocomplete') || '').toLowerCase()
    if (/password|cc-|one-time-code|otp/.test(autocomplete)) return false
    return true
  }

  function clickable(el: Element) {
    if (!(el instanceof HTMLElement)) return false
    if ((el instanceof HTMLButtonElement || el instanceof HTMLInputElement) && el.disabled) return false
    if (el.getAttribute('aria-disabled') === 'true') return false
    if (
      !el.matches(
        'button,input[type=button],input[type=submit],input[type=reset],input[type=checkbox],input[type=radio],a[href],summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=menuitem],[role=tab],[role=option],[role=combobox],[role=switch],[role=slider],[role=treeitem],[draggable=true],canvas,input[type=range]',
      )
    )
      return false
    if (el.matches('a[href][download]')) return false
    if (el instanceof HTMLAnchorElement) {
      const href = (el.getAttribute('href') || '').trim().toLowerCase()
      if (href.startsWith('javascript:') || href.startsWith('data:') || href.startsWith('blob:')) return false
    }
    return true
  }

  function plainTextOf(el: Element) {
    const parts: string[] = []
    if (el instanceof HTMLInputElement) {
      const type = (el.type || 'text').toLowerCase()
      if (type === 'submit' || type === 'button' || type === 'reset') parts.push(el.value || '')
    }
    const named = el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('placeholder') || el.getAttribute('name') || ''
    if (named) parts.push(named)
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return clean(parts.join(' '), 160)
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement
      const raw = node.nodeValue
      if (!parent || !raw || !raw.trim() || parent.closest(TEXT_SKIP) || !safeContext(parent)) continue
      if (parent !== el && !visible(parent)) continue
      parts.push(raw)
    }
    return clean(parts.join(' '), 160)
  }

  const DANGER =
    /提交|提交订单|下单|购买|支付|付款|转账|汇款|提现|充值|确认支付|发布|发帖|发表|删除|移除|注销|解绑|确认修改|保存修改|保存设置|撤销|取消订单|立即支付|确认|submit|send|post|publish|delete|remove|pay|buy|purchase|checkout|transfer|withdraw|deposit|confirm|unsubscribe|drop|destroy|payout|wire|place[-_ ]?order|delete account|sign out|log out/i
  const LINK_DANGER = /删除|delete|移除|remove|unsubscribe|注销|退出|log[-_ ]?out|sign[-_ ]?out|取消|支付|付款|转账|checkout/i

  function plainMeta(el: Element, label: string): PageElementMeta {
    const tag = el.tagName.toLowerCase()
    const rawType = (el.getAttribute('type') || (el instanceof HTMLInputElement ? el.type : '') || '').toLowerCase()
    const role = (el.getAttribute('role') || '').toLowerCase()
    const form = !!el.closest('form')
    const type = tag === 'button' ? rawType || (form ? 'submit' : 'button') : rawType
    const text = plainTextOf(el)
    const combined = `${label} ${text}`
    let plain: boolean
    if (SENSITIVE.test(combined) || SENSITIVE.test(attrSignature(el))) {
      plain = false
    } else if (el instanceof HTMLInputElement && ['text', 'search', 'email', 'tel', 'url'].includes(type || 'text')) {
      // Plain text input: rememberable only when safe text entry cannot submit or trigger actions.
      plain = form ? false : !DANGER.test(combined)
    } else if (
      (el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(type)) ||
      role === 'checkbox' ||
      role === 'radio' ||
      role === 'tab' ||
      role === 'option' ||
      role === 'menuitem'
    ) {
      plain = role !== 'switch' && !DANGER.test(combined) && !/删除|删除账号|注销|退出|关闭账户|delete|remove|unsubscribe|transfer|pay|purchase|buy|checkout/i.test(combined)
    } else if (el instanceof HTMLAnchorElement || role === 'link') {
      let sameSiteTarget = false
      try {
        const href = (el instanceof HTMLAnchorElement ? el.href : el.getAttribute('href') || '').trim()
        const resolved = href ? new URL(href, location.href) : undefined
        const protocolOk = !!resolved && (resolved.protocol === 'http:' || resolved.protocol === 'https:')
        sameSiteTarget = protocolOk && resolved.origin === location.origin
      } catch {
        sameSiteTarget = false
      }
      const hasDownload = el.hasAttribute('download')
      plain = !LINK_DANGER.test(combined) && !(el.getAttribute('target') && el.getAttribute('target') !== '_self') && sameSiteTarget && !hasDownload
    } else if (el instanceof HTMLButtonElement || el instanceof HTMLInputElement || role === 'button') {
      // Any button-like control inside a form, or carrying form action overrides, may submit or navigate.
      const formAction = el.hasAttribute('formaction') || el.hasAttribute('formmethod') || el.hasAttribute('formtarget')
        || (el.getAttribute('form') || '').trim() !== ''
      const tagIsControl = el instanceof HTMLButtonElement || (el instanceof HTMLInputElement && ['submit', 'button', 'reset', 'image'].includes(type))
      if (form || formAction || (tagIsControl && type === 'submit')) {
        plain = false
      } else {
        plain = !DANGER.test(combined)
      }
    } else {
      plain = false
    }
    return { tag, type, role, form, text, plain }
  }

  const STYLE_KEYS = ['display','visibility','opacity','color','backgroundColor','borderColor','fontSize','fontWeight','fontFamily','textAlign','cursor'] as const

  function inspectOf(el: Element): PageInspect {
    const rect = el.getBoundingClientRect()
    const style = getComputedStyle(el)
    const safe: Record<string, string> = {}
    for (const key of STYLE_KEYS) {
      const value = style[key] || ''
      safe[key] = /url\(|data:|expression\(|javascript:/i.test(value) ? '（已隐藏）' : clean(value, 120)
    }
    return {
      ref: '',
      label: '',
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute('type') || '').toLowerCase(),
      role: (el.getAttribute('role') || '').toLowerCase(),
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      style: {
        display: safe.display, visibility: safe.visibility, opacity: safe.opacity,
        color: safe.color, backgroundColor: safe.backgroundColor, borderColor: safe.borderColor,
        fontSize: safe.fontSize, fontWeight: safe.fontWeight, fontFamily: safe.fontFamily,
        textAlign: safe.textAlign, cursor: safe.cursor,
      },
      visible: visible(el),
    }
  }

  function labelOf(el: Element) {
    const associated = (el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)
      ? el.labels?.[0] : null
    const caption = associated && Array.from(associated.childNodes)
      .filter(n => n.nodeType === Node.TEXT_NODE || (n instanceof Element && !n.matches('input,select,textarea') && !n.querySelector('input,select,textarea')))
      .map(n=>n.textContent).join(' ').trim().replace(/[:：*\s]+$/, '')
    const named =
      el.getAttribute('aria-label') ||
      (el instanceof HTMLInputElement && ['submit','button'].includes(el.type) ? el.value : '') ||
      caption ||
      el.getAttribute('title') ||
      el.getAttribute('placeholder') ||
      el.getAttribute('name') ||
      el.getAttribute('id') ||
      ''
    const valueFields = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
    let text = valueFields ? clean(named, 80) : ''
    const ownsValue = (node: Element) =>
      node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement
    if (!valueFields && !el.querySelector('input,textarea,select') && visible(el)) {
      const parts: string[] = []
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement
        const raw = node.nodeValue
        if (!parent || !raw || !raw.trim() || parent.closest(TEXT_SKIP) || ownsValue(parent)) continue
        if (!safeContext(parent)) continue
        if (parent !== el && !visible(parent)) continue
        parts.push(raw)
      }
      text = clean(parts.join(' '), 80)
    }
    if (!text) text = clean(named, 80)
    if (!text && el instanceof HTMLInputElement) text = el.type === 'submit' ? '提交' : el.type === 'checkbox' ? '勾选框' : '文本框'
    if (!text && el instanceof HTMLTextAreaElement) text = '文本框'
    return text || '元素'
  }

  function roots() {
    const all: (Document | ShadowRoot)[] = [document]
    let budget = 16000
    for (const root of all) {
      for (const el of root.querySelectorAll('*')) {
        if (--budget <= 0 || all.length >= 64) return all
        if (el.shadowRoot && safeContext(el)) all.push(el.shadowRoot)
      }
    }
    return all
  }

  function visibleText(limit: number) {
    if (!document.body) return ''
    const parts: string[] = []
    let total = 0
    for (const root of roots()) {
    const walker = document.createTreeWalker(root === document ? document.body : root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement
      const raw = node.nodeValue
      if (!parent || !raw || !raw.trim() || parent.closest(TEXT_SKIP) || !safeContext(parent) || !visible(parent)) continue
      const piece = clean(raw, 4000)
      if (!piece || SENSITIVE.test(piece) || TOKENISH.test(piece)) continue
      if (total + piece.length + 1 > limit || parts.length >= 600) break
      parts.push(piece)
      total += piece.length + 1
    }
    }
    return clean(parts.join(' '), limit)
  }

  function newToken() {
    try {
      return crypto.randomUUID()
    } catch {
      return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2)
    }
  }

  function buildSnapshot(): PageSnapshot {
    const token = newToken()
    const refs = new Map<string, Element>()
    const elements: PageElement[] = []
    const short = token.replace(/[^a-z0-9]/gi, '').slice(0, 8)
    const nodes = roots().flatMap(root => Array.from(root.querySelectorAll(ELEMENT_SELECTOR)))
    let index = 0
    for (let i = 0; i < nodes.length && elements.length < 160; i++) {
      const el = nodes[i]
      const kind: PageElement['kind'] | undefined =
        el.matches('input[type=file]:not(:disabled)') ? 'upload'
        : el.matches('a[download][href]') ? 'download'
        : el.matches('select:not(:disabled)') ? 'select'
        : fillable(el) ? 'fill' : clickable(el) ? (el.matches('[draggable=true]') ? 'drag' : 'click') : undefined
      if (!kind || !visible(el) || !safeContext(el)) continue
      let label = labelOf(el) || el.localName
      if (el instanceof HTMLSelectElement) label += ' [' + Array.from(el.options).slice(0,15).map(o => clean(o.text,40)).join(' | ') + ']'
      if (SENSITIVE.test(label) || TOKENISH.test(label)) continue
      const ref = 'e' + short + '_' + index++
      refs.set(ref, el)
      elements.push({ ref, kind, label, meta: plainMeta(el, label) })
    }
    const snapshot: PageSnapshot = {
      token,
      url: location.href,
      title: clean(document.title || '', 200),
      text: visibleText(4000),
      elements,
    }
    store.state = { token, url: snapshot.url, doc: document, refs }
    return snapshot
  }

  function stateFor(token: string) {
    const state = store.state
    if (!state || state.token !== token || state.doc !== document || state.url !== location.href) return undefined
    return state
  }

  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  if (action.op === 'read') return { ok: true, snapshot: buildSnapshot() }

  if (action.op === 'upload') {
    const el = stateFor(action.token)?.refs.get(action.ref)
    if (!(el instanceof HTMLInputElement) || el.type !== 'file' || el.disabled || !el.isConnected ||
        !safeContext(el) || !visible(el)) return { ok: false, reason: '文件输入框不可用。' }
    // Browser Harness helpers.upload_file in-memory branch. Never expose a local
    // absolute path or a live filesystem handle to the guest page.
    const transfer = new DataTransfer()
    transfer.items.add(new File([Uint8Array.from(atob(action.data), c => c.charCodeAt(0))], action.name, { type: action.type }))
    el.files = transfer.files
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true }
  }
  if (action.op === 'target') {
    const state = stateFor(action.token)
    if (!state) return { ok: false, reason: '快照已过期，请先读取页面。' }
    const at = (x: number, y: number) => {
      let el = document.elementFromPoint(x, y)
      while (el?.shadowRoot) {
        const next = el.shadowRoot.elementFromPoint(x, y)
        if (!next || next === el) break
        el = next
      }
      return el
    }
    const coord = action.x !== undefined && action.y !== undefined
    const el = coord ? at(action.x!, action.y!) : state.refs.get(action.ref ?? '')
    if (!(el instanceof HTMLElement) || !el.isConnected || !visible(el) || !safeContext(el) ||
        el.matches(':disabled,[aria-disabled=true]')) return { ok: false, reason: '目标已失效或不可操作。' }
    if (coord && ![...state.refs.values()].some(node => node === el || node.contains(el)))
      return { ok: false, reason: '坐标未命中可操作控件。' }
    const intent = action.intent
    if (intent === 'download' && el instanceof HTMLAnchorElement && el.hasAttribute('download')) {
      return { ok: true, point: { href: el.href, x:0,y:0,width:0,height:0 } }
    }
    if (intent === 'select') {
      if (!(el instanceof HTMLSelectElement)) return { ok: false, reason: '不是原生选项框。' }
      const option = Array.from(el.options).find(o => !o.disabled && (o.value === action.text || o.text.trim() === action.text))
      if (!option) return { ok:false, reason:'找不到匹配的选项。' }
      el.value = option.value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true }
    }
    if (['click','doubleClick','rightClick','drag'].includes(intent) &&
        (!clickable(el) && !fillable(el) && !el.closest('button,[role=button]') || el.closest('input[type=file],a[download]')))
      return { ok: false, reason: '该控件不支持此操作。' }
    if (!coord) el.scrollIntoView({ block:'nearest', inline:'nearest', behavior:'instant' })
    const rect = el.getBoundingClientRect()
    const x = coord ? action.x! : Math.floor((Math.max(rect.left,0) + Math.min(rect.right,innerWidth)) / 2)
    const y = coord ? action.y! : Math.floor((Math.max(rect.top,0) + Math.min(rect.bottom,innerHeight)) / 2)
    const hit = at(x, y)
    if (!hit || hit !== el && !el.contains(hit)) return { ok: false, reason:'元素被遮挡，请重新观察。' }
    if (intent === 'press' || intent === 'fill') {
      if (!fillable(el) && !(intent === 'press' && clickable(el))) return { ok:false, reason:'不允许向此控件输入。' }
      el.focus({ preventScroll:true })
      if ((el.getRootNode() as Document | ShadowRoot).activeElement !== el) return { ok:false, reason:'控件未获得焦点。' }
      if (intent === 'fill' && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) el.select()
    }
    if (intent !== 'screenshot') el.animate?.([
      { outline:'3px solid #ff9826',outlineOffset:'2px' }, { outline:'3px solid transparent',outlineOffset:'4px' },
    ],{ duration:850, easing:'ease-in' })
    return { ok:true,point:{ x, y, width:rect.width, height:rect.height } }
  }

  if (action.op === 'verify') {
    if (typeof action.phrase !== 'string' || !action.phrase.trim()) return { ok: false, reason: '验证需要提供要查找的文本。' }
    if (!stateFor(action.token)) return { ok: false, reason: '页面快照已过期，请重新读取。' }
    const phrase = clean(action.phrase, 2000)
    const found = phrase.length > 0 && visibleText(20000).includes(phrase)
    return { ok: true, found }
  }

  if (action.op === 'checkFields') {
    const state=stateFor(action.token)
    if(!state) return {ok:false,reason:'表单已变化，已停止。'}
    for(const field of action.fields){
      const el=state.refs.get(field.ref)
      if(!el || !el.isConnected || !safeContext(el) || !visible(el) || labelOf(el)!==field.label || el.matches(':disabled,[aria-disabled=true]'))
        return {ok:false,reason:'控件已变化，未通过表单核对。'}
      const matches=el instanceof HTMLSelectElement
        ? el.value===field.text || el.selectedOptions[0]?.text.trim()===field.text
        : (el instanceof HTMLInputElement||el instanceof HTMLTextAreaElement) && fillable(el) && el.value===field.text
      if(!matches)return {ok:false,reason:'字段值与预期不一致，已停止。'}
    }
    if(action.button){
      const button=state.refs.get(action.button)
      if(!button || !button.isConnected || !safeContext(button) || !visible(button) || !clickable(button) ||
        !button.matches('button,[role=button],input[type=button],input[type=submit]') || labelOf(button)!==action.submitLabel)
        return {ok:false,reason:'提交按钮已变化，未点击。'}
    }
    return {ok:true}
  }

  if (action.op === 'connected') {
    const element=stateFor(action.token)?.refs.get(action.ref)
    if(!element)return {ok:false,reason:'页面已变化，请重新读取。'}
    return {ok:true,found:element.isConnected}
  }
  if (action.op === 'inspect') {
    const state = stateFor(action.token)
    if (!state) return { ok: false, reason: '页面快照已过期，请重新读取。' }
    const el = state.refs.get(action.ref)
    if (!el || !el.isConnected || !safeContext(el)) {
      return { ok: false, reason: '元素引用已过期或当前不可见，请重新读取。' }
    }
    const info = inspectOf(el)
    info.ref = action.ref
    info.label = labelOf(el)
    return { ok: true, inspect: info }
  }

  if (action.op === 'scroll') {
    const state = stateFor(action.token)
    if (!state) return { ok: false, reason: '页面快照已过期，请重新读取。' }
    const raw = typeof action.delta === 'number' && Number.isFinite(action.delta) ? Math.round(action.delta) : 0
    const delta = Math.max(-2000, Math.min(2000, raw))
    try {
      window.scrollBy({ top: delta, behavior: 'auto' })
    } catch {
      return { ok: false, reason: '滚动页面失败。' }
    }
    await delay(30)
    const root = document.scrollingElement || document.documentElement
    const max = Math.max(0, root.scrollHeight - root.clientHeight)
    const y = Math.max(0, Math.round(window.scrollY || root.scrollTop || 0))
    return {
      ok: true,
      snapshot: buildSnapshot(),
      scroll: { x: Math.round(window.scrollX || root.scrollLeft || 0), y, delta, atTop: y <= 0, atBottom: y >= max - 1 },
    }
  }

  if (action.op === 'wait') {
    if (typeof action.phrase !== 'string' || !action.phrase.trim()) return { ok: false, reason: '等待需要提供要查找的文本。' }
    const state = stateFor(action.token)
    if (!state) return { ok: false, reason: '页面快照已过期，请重新读取。' }
    const phrase = clean(action.phrase, 2000)
    if (!phrase) return { ok: false, reason: '等待需要提供要查找的文本。' }
    const matches=()=>visibleText(40000).includes(phrase) ||
      roots().some(root=>Array.from(root.querySelectorAll(ELEMENT_SELECTOR)).some(el=>{
        if (!safeContext(el) || !visible(el) || (!clickable(el) && !fillable(el))) return false
        const label=labelOf(el)
        return !SENSITIVE.test(label) && !TOKENISH.test(label) && label.includes(phrase)
      }))
    if(matches())return {ok:true,found:true}
    return new Promise<PageResult>(resolve=>{
      let done=false
      const finish=(found:boolean)=>{
        if(done)return
        done=true
        clearTimeout(deadline)
        clearInterval(fallback)
        observer.disconnect()
        resolve({ok:true,found})
      }
      const check=()=>{
        if(!stateFor(action.token))finish(false)
        else if(matches())finish(true)
      }
      const observer=new MutationObserver(check)
      const deadline=setTimeout(()=>finish(false),Math.min(action.timeout,15000))
      const fallback=setInterval(check,250)
      for(const root of roots())observer.observe(root,{subtree:true,childList:true,characterData:true,attributes:true,
        attributeFilter:['class','hidden','style','aria-hidden']})
      check()
    })
  }

  if (action.op === 'click' || action.op === 'fill') {
    const state = stateFor(action.token)
    if (!state) return { ok: false, reason: '页面快照已过期，请重新读取。' }
    const el = state.refs.get(action.ref)
    if (!el || !el.isConnected || !(el instanceof HTMLElement) || !visible(el) || !safeContext(el)) {
      return { ok: false, reason: '元素引用已过期或当前不可见，请重新读取。' }
    }
    if (action.op === 'click') {
      if (!clickable(el)) return { ok: false, reason: '该元素当前不可点击或不允许操作。' }
      try {
        el.click()
      } catch {
        return { ok: false, reason: '点击元素失败。' }
      }
      if(action.compact)return {ok:true}
      return { ok: true, snapshot: buildSnapshot() }
    }
    if (!fillable(el)) return { ok: false, reason: '只允许填写安全的普通文本框，不能填写密码、支付或凭证字段。' }
    const value = typeof action.value === 'string' ? action.value.slice(0, 2000) : ''
    try {
      el.focus({ preventScroll: true })
      const target = el as HTMLInputElement | HTMLTextAreaElement
      const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter) setter.call(target, value)
      else target.value = value
      target.dispatchEvent(new Event('input', { bubbles: true }))
      target.dispatchEvent(new Event('change', { bubbles: true }))
    } catch {
      return { ok: false, reason: '填写文本框失败。' }
    }
    if(action.compact)return {ok:true}
    return { ok: true, snapshot: buildSnapshot() }
  }

  return { ok: false, reason: '不支持的页面操作。' }
}
