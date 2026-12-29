/// <reference lib="dom" />
import type { AppBox } from '../shared/plugin-app'

export type Geometry = { viewport: AppBox; controls: AppBox | null }
export function check(value: unknown): asserts value {
  if (!value) throw new Error('Application view unavailable')
}
export function trusted() {
  return (
    process.isMainFrame &&
    process.contextIsolated &&
    process.sandboxed &&
    window.top === window &&
    location.origin === 'https://best.invalid' &&
    location.pathname === '/' &&
    !location.search
  )
}
const roots = new WeakMap<HTMLElement, ShadowRoot>()
export function inside(box: AppBox, x: number, y: number) {
  return x >= box[0] && y >= box[1] && x < box[2] && y < box[3]
}

export function appSurface(bounds: () => number[] | null, css: string) {
  const viewport = document.querySelector<HTMLElement>('[data-plugin-container]:not([data-plugin-task-viewport])')
  const parent = viewport?.parentElement
  const slot = viewport?.previousElementSibling
  const toolbar = slot?.previousElementSibling
  check(viewport && parent && slot instanceof HTMLElement && toolbar instanceof HTMLElement)
  const ratio = devicePixelRatio
  const original = location.href
  const workspace = parent.parentElement
  let dialog: HTMLDialogElement | undefined
  let revealed = false
  let shadow: ShadowRoot | undefined
  const content = document.createElement('div')
  content.style.cssText = 'height:100%;overflow:auto;overscroll-behavior:contain;visibility:hidden;pointer-events:none'
  function mask(hidden: boolean) {
    content.style.visibility = hidden ? 'hidden' : 'visible'
    content.style.pointerEvents = hidden ? 'none' : 'auto'
  }

  const measure = (displayed: boolean, readEnded = false): Geometry | 'obscured' => {
    check(
      trusted() &&
        original === location.href &&
        !location.hash.startsWith('#/login') &&
        devicePixelRatio === ratio &&
        (!window.visualViewport || window.visualViewport.scale === 1) &&
        document.visibilityState === 'visible' &&
        viewport.isConnected &&
        viewport.parentElement === parent &&
        parent.hasAttribute('data-plugin-workspace') &&
        viewport.previousElementSibling === slot &&
        slot.previousElementSibling === toolbar &&
        toolbar.hasAttribute('data-plugin-toolbar') &&
        slot.hasAttribute('data-plugin-app-controls') &&
        !slot.childNodes.length &&
        !slot.closest('[inert],[aria-hidden="true"]') &&
        workspace &&
        parent.parentElement === workspace &&
        !parent.closest('[hidden],[inert],[aria-hidden="true"]') &&
        parent.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        toolbar.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        document.querySelector('[data-plugin-container]:not([data-plugin-task-viewport])') === viewport &&
        document.querySelectorAll('[data-plugin-app-controls]').length === 1,
    )
    for (let node: HTMLElement | null = slot; node; node = node.parentElement) {
      const style = getComputedStyle(node)
      check(style.opacity === '1' && style.filter === 'none' && style.clipPath === 'none')
    }
    if (viewport.dataset.obscured === 'true') {
      check(
        displayed &&
          readEnded &&
          viewport.inert &&
          slot.hidden &&
          getComputedStyle(viewport).visibility === 'hidden' &&
          !viewport.hidden,
      )
      dialog = leaveDialog(workspace, dialog)
      return 'obscured'
    }
    check(viewport.dataset.obscured === 'false' && !viewport.inert && !viewport.hidden && !dialog?.isConnected)
    dialog = undefined
    let controls: AppBox | null = null
    if (readEnded) {
      check(displayed && (!revealed || !slot.hidden) && !slot.getBoundingClientRect().height)
    } else if (slot.hidden) check(!revealed)
    else {
      check(displayed)
      if (!revealed) {
        shadow = roots.get(slot) ?? slot.attachShadow({ mode: 'closed' })
        roots.set(slot, shadow)
        const style = document.createElement('style')
        style.textContent =
          css +
          '\n:host{display:block!important;flex:none!important;min-height:0!important;overflow:hidden!important;-webkit-app-region:no-drag!important}:host([hidden]){display:none!important} *{-webkit-app-region:no-drag!important} pre{-webkit-user-select:none!important}'
        shadow.replaceChildren(style, content)
        revealed = true
      }
      check(
        shadow &&
          content.parentNode === shadow &&
          slot.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      )
      const area = parent.getBoundingClientRect()
      const bar = toolbar.getBoundingClientRect()
      const height = Math.min(450, Math.floor((Math.min(innerHeight, area.bottom) - bar.bottom) * 0.6))
      check(height >= 70 && bar.height > 0)
      if (content.style.height !== height + 'px') content.style.height = height + 'px'
      const r = slot.getBoundingClientRect()
      controls = [Math.ceil(r.left), Math.ceil(r.top), Math.floor(r.right), Math.floor(r.bottom)]
      const [left, top, right, bottom] = controls
      check(
        left >= Math.max(0, area.left) &&
          top >= bar.bottom &&
          right <= Math.min(innerWidth, area.right) &&
          bottom <= innerHeight &&
          right > left &&
          bottom > top &&
          Math.abs(r.height - height) < 1,
      )
      for (const x of [left, (left + right) / 2, right - 1])
        for (const y of [top, (top + bottom) / 2, bottom - 1]) check(document.elementFromPoint(x, y) === slot)
    }
    const box = bounds()
    check(box && box.length === 4 && (!controls || controls[3] <= box[1]))
    return { viewport: box as AppBox, controls }
  }
  return {
    slot,
    content,
    includes(node: Node) {
      return node === toolbar || node === viewport || node === slot || node.contains(parent)
    },
    mask,
    measure,
    get shadow() {
      return shadow
    },
    clear() {
      mask(true)
      if (content.parentNode === shadow) shadow?.replaceChildren()
    },
  }
}

// No renderer message can claim the presence of a leave prompt. Recheck
// the original modal and the original mount on every obscure pulse.
function leaveDialog(workspace: HTMLElement, previous?: HTMLDialogElement) {
  const overlays = document.querySelectorAll(
    'dialog[open], [aria-modal="true"]:not([hidden]), [role="menu"]:not([hidden])',
  )
  const dialog = overlays[0]
  check(
    overlays.length === 1 &&
      dialog instanceof HTMLDialogElement &&
      (!previous || dialog === previous) &&
      dialog.parentElement === workspace &&
      dialog === workspace.lastElementChild &&
      dialog.matches(':modal') &&
      dialog.getAttribute('aria-label') === '离开应用' &&
      dialog.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      !dialog.closest('[hidden],[inert],[aria-hidden="true"]'),
  )
  const buttons = dialog.querySelectorAll('button')
  check(
    buttons.length === 2 &&
      buttons[0].textContent?.trim() === '继续使用' &&
      buttons[1].textContent?.trim() === '放弃并离开' &&
      !buttons[0].disabled &&
      !buttons[1].disabled,
  )
  const rect = dialog.getBoundingClientRect()
  check(
    rect.width > 0 &&
      rect.height > 0 &&
      dialog.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
  )
  return dialog
}

type LayoutCommand = ({ action: 'layout' } & Geometry) | { action: 'obscure' } | { action: 'resume'; viewport: AppBox }

// A pulse confirms a particular geometry. A late ack for an older rectangle
// must not reveal controls, even if the window moved away and back.
export function trackLayout(send: (layout: LayoutCommand) => number, mask: () => void, reveal: () => void) {
  let last = '',
    sent = -Infinity,
    version = 0,
    confirmed = 0,
    hasControls = false
  const waiting: { n: number; version: number; at: number }[] = []
  let ended = false
  let obscured = false
  let resume = 0
  function endRead() {
    if (ended) return
    ended = true
    mask()
    version++
    last = ''
  }
  function update(value: Geometry | 'obscured') {
    const now = performance.now()
    check(!waiting.length || now - waiting[0].at < 1500)
    const cover = value === 'obscured'
    check(ended ? cover || value.controls === null : !cover && (!hasControls || value.controls))
    const next = JSON.stringify(value)
    if (last !== next) {
      mask()
      version++
      last = next
      hasControls = !cover && !!value.controls
    } else if (now - sent < 480) return
    sent = now
    const command: LayoutCommand = cover
      ? { action: 'obscure' }
      : obscured
        ? { action: 'resume', viewport: value.viewport }
        : { action: 'layout', ...value }
    obscured = cover
    const n = send(command)
    if (command.action === 'resume') resume = n
    waiting.push({ n, version, at: now })
  }
  function ack(n: number) {
    const first = waiting.shift()
    check(first && first.n === n && performance.now() - first.at < 1500)
    if (n === resume) resume = 0
    if (!ended && first.version === version && hasControls && confirmed !== version) {
      confirmed = version
      reveal()
    }
  }
  function ready(value: Geometry) {
    return (
      !ended &&
      hasControls &&
      confirmed === version &&
      JSON.stringify(value) === last &&
      (!waiting.length || performance.now() - waiting[0].at < 1500)
    )
  }
  return { update, ack, ready, endRead, obscured: () => obscured || resume !== 0 }
}
