import type { WebContents } from 'electron'

// This entire function runs in Chromium's isolated world, without preload,
// Node, host bindings or page-world prototypes. Only the main frame is read.
function visibleTextAt(x: number, y: number) {
  const target = document.elementFromPoint(x, y)
  const blocked = [
    'form',
    'input',
    'textarea',
    'select',
    'option',
    'label',
    'button',
    'output',
    'iframe',
    'object',
    'embed',
    'canvas',
    'video',
    'script',
    'style',
    'noscript',
    '[hidden]',
    '[inert]',
    '[aria-hidden="true"]',
    '[contenteditable]',
    '[data-sensitive]',
    '[data-private]',
    '[role=textbox]',
    '[role=searchbox]',
    '[role=combobox]',
    '[role=spinbutton]',
    '[role=option]',
  ].join(',')
  if (
    !(target instanceof HTMLElement) ||
    target.matches('html, body') ||
    target.isContentEditable ||
    target.shadowRoot ||
    target.closest(blocked) ||
    target.querySelector(blocked)
  )
    return ''

  // Reject the entire pick if it contains private controls or hidden content.
  // Avoid innerText/textContent on containers, which can include clipped,
  // transparent, offscreen or otherwise concealed descendants.
  const sensitive =
    /password|passcode|passphrase|secret|credential|token|otp\b|api[-_ ]?key|one[-_ ]?time|security[-_ ]?code|credit[-_ ]?card|验证码|密码|密钥|私钥|口令|银行卡|身份证/i
  const nodes = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
  const parts: string[] = []
  let size = 0
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    const parent = node.parentElement
    if (!parent || !node.nodeValue?.trim()) continue
    if (
      parts.length >= 100 ||
      node.nodeValue.length > 4096 ||
      !parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      return ''
    for (let el: Element | null = parent; el; el = el.parentElement) {
      if (sensitive.test(el.id + ' ' + el.getAttribute('class') + ' ' + el.getAttribute('aria-label')))
        return ''
      const style = getComputedStyle(el)
      if (Number(style.opacity) < 0.5 || style.clipPath !== 'none' || style.filter !== 'none') return ''
    }
    const style = getComputedStyle(parent)
    if (
      parseFloat(style.fontSize) < 8 ||
      style.getPropertyValue('-webkit-text-security') !== 'none' ||
      style.getPropertyValue('-webkit-text-fill-color') === 'rgba(0, 0, 0, 0)'
    )
      return ''
    const range = document.createRange()
    range.selectNodeContents(node)
    const rects = range.getClientRects()
    if (!rects.length || rects.length > 120) return ''
    for (const rect of rects) {
      if (
        rect.left < 0 ||
        rect.right > innerWidth ||
        rect.top < 0 ||
        rect.bottom > innerHeight ||
        rect.height < 4
      )
        return ''
      for (const fraction of [0.05, 0.5, 0.95]) {
        if (
          document.elementFromPoint(rect.left + rect.width * fraction, rect.top + rect.height / 2) !== parent
        )
          return ''
      }
    }
    const piece = node.nodeValue.trim()
    size += piece.length
    if (size > 4096) return ''
    parts.push(piece)
  }
  const value = parts.join(' ').trim()
  if (
    sensitive.test(value) ||
    /Bearer\s|-----BEGIN|(?:\d[ -]?){10}|[\w.+-]+@[\w.-]+\.[a-z]+|[a-z0-9_-]{24,}/i.test(value)
  )
    return ''
  return value.slice(0, 2000)
}

export async function pickVisibleText(wc: WebContents, x: number, y: number): Promise<string> {
  try {
    const zoom = wc.getZoomFactor()
    if (!Number.isFinite(x / zoom) || !Number.isFinite(y / zoom) || zoom <= 0) return ''
    // Only native numeric coordinates are interpolated. No user gesture is
    // forwarded, and a page error must never fall back to its main world.
    const code = `(${visibleTextAt.toString()})(${x / zoom},${y / zoom})`
    const result: unknown = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }], false)
    return typeof result === 'string' && result.length <= 2000
      ? result
          .replace(/[\p{Cf}\p{Cs}]/gu, '')
          .replace(/[\p{Cc}]+/gu, ' ')
          .trim()
      : ''
  } catch {
    return ''
  }
}
