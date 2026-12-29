/// <reference lib="dom" />
import type { AppAction } from '@best/workspace/plugin-app-host'
import type { AppBox, AppProof } from '../shared/plugin-app'
import { check, inside } from './app-layout'

type Action = AppAction | 'sources'
// Only these App13 controls can initiate an action. Unknown or changed
// controls cannot inherit an activation from a nearby button.
const actions = new Map<string, Action>([
  ['查询工具', 'sources'],
  ['选择', 'input'],
  ['核对参数', 'prepare'],
  ['允许本次查询', 'allow'],
  ['拒绝', 'deny'],
])
type Capture = { event: MouseEvent; proof: AppProof; action: Action; index?: number }
type Key = { button: HTMLButtonElement; key: 'Enter' | ' '; ready: boolean }

// Register before ordinary renderer code. Composed input and keyboard events
// can expose text outside a closed root even though the target is retargeted.
export function protectEditor() {
  let active: { slot: HTMLElement; shadow: ShadowRoot; key: (e: KeyboardEvent) => void } | undefined
  function shield(e: Event) {
    if (!active || e.target !== active.slot) return
    e.stopImmediatePropagation()
    if (['copy', 'cut', 'dragstart', 'drop'].includes(e.type)) e.preventDefault()
    if (!e.isTrusted) return
    const target = active.shadow.activeElement
    if (e instanceof KeyboardEvent) {
      active.key(e)
      if (e.key === 'Escape' && e.type === 'keydown' && target)
        target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }))
    }
    if (e.type === 'input' && target instanceof HTMLInputElement && target.type === 'text') {
      // React observes the already changed value inside this isolated root.
      target.dispatchEvent(new Event('input', { bubbles: true }))
    }
  }
  for (const type of [
    'keydown',
    'keypress',
    'keyup',
    'beforeinput',
    'input',
    'compositionstart',
    'compositionupdate',
    'compositionend',
    'paste',
    'cut',
    'copy',
    'dragstart',
    'drop',
  ])
    window.addEventListener(type, shield, true)
  return (next?: typeof active) => {
    active = next
  }
}

export function gestureGate(
  slot: HTMLElement,
  shadow: ShadowRoot,
  box: () => AppBox | null,
  signal: AbortSignal,
  protect: ReturnType<typeof protectEditor>,
) {
  let pressed: Key | undefined
  let captured: Capture | undefined
  function reset() {
    pressed = undefined
    captured = undefined
  }
  function keyboard(e: KeyboardEvent) {
    const button = shadow.activeElement
    if (
      !e.isTrusted ||
      e.repeat ||
      e.isComposing ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      !(button instanceof HTMLButtonElement) ||
      button.disabled ||
      !document.hasFocus() ||
      !box()
    ) {
      reset()
      return
    }
    if (e.type === 'keydown') {
      reset()
      if (e.key === 'Enter' || e.key === ' ') pressed = { button, key: e.key, ready: e.key === 'Enter' }
    } else if (e.type === 'keyup') {
      if (e.key === ' ' && pressed?.button === button && pressed.key === ' ') pressed.ready = true
      else reset()
    }
  }
  protect({ slot, shadow, key: keyboard })
  signal.addEventListener(
    'abort',
    () => {
      reset()
      protect()
    },
    { once: true },
  )
  window.addEventListener('blur', reset, { signal })
  shadow.addEventListener(
    'focusout',
    () => {
      pressed = undefined
    },
    { signal },
  )
  shadow.addEventListener('pointerdown', reset, { capture: true, signal })

  function capture(event: Event) {
    captured = undefined
    const key = pressed
    pressed = undefined
    const rect = box()
    const button = event.composedPath().find((node): node is HTMLButtonElement => node instanceof HTMLButtonElement)
    if (
      !rect ||
      !(event instanceof MouseEvent) ||
      !event.isTrusted ||
      !document.hasFocus() ||
      !navigator.userActivation.isActive ||
      !button ||
      button.disabled ||
      !button.isConnected ||
      button.getRootNode() !== shadow ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey ||
      !button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    )
      return
    const label = button.textContent?.trim()
    const choices = Array.from(shadow.querySelectorAll('button[aria-label^="选择 "]'))
    const action = label && actions.get(label)
    if (!action) return
    const index = choices.indexOf(button)
    if (action === 'input' && index < 0) return
    const [left, top, right, bottom] = visibleButton(button, rect)
    if (left >= right || top >= bottom) return
    const hit = (x: number, y: number) =>
      document.elementFromPoint(x, y) === slot && button.contains(shadow.elementFromPoint(x, y))
    const via =
      event.detail === 1
        ? 'mouse'
        : event.detail === 0 && key?.ready && key.button === button && shadow.activeElement === button
          ? key.key
          : undefined
    if (!via || !hit((left + right) / 2, (top + bottom) / 2)) return
    if (
      via === 'mouse' &&
      (!inside([left, top, right, bottom], event.clientX, event.clientY) || !hit(event.clientX, event.clientY))
    )
      return
    captured = { action, event, index, proof: { via, button: [left, top, right, bottom] } }
  }
  shadow.addEventListener('click', capture, { capture: true, signal })
  shadow.addEventListener('click', reset, { signal })
  function take(action: Action, event?: MouseEvent, index?: number) {
    const record = captured
    captured = undefined
    check(
      !signal.aborted &&
        record &&
        record.action === action &&
        (action === 'sources' || record.event === event) &&
        (action !== 'input' || record.index === index) &&
        record.event.eventPhase !== Event.NONE &&
        document.hasFocus() &&
        navigator.userActivation.isActive &&
        box(),
    )
    return record.proof
  }
  return { take, reset }
}

function visibleButton(button: HTMLElement, strip: AppBox): AppBox {
  const r = button.getBoundingClientRect()
  let [left, top, right, bottom] = [
    Math.max(r.left, strip[0]),
    Math.max(r.top, strip[1]),
    Math.min(r.right, strip[2]),
    Math.min(r.bottom, strip[3]),
  ]
  for (let node = button.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node)
    const rect = node.getBoundingClientRect()
    if (style.overflowX !== 'visible') {
      left = Math.max(left, rect.left)
      right = Math.min(right, rect.right)
    }
    if (style.overflowY !== 'visible') {
      top = Math.max(top, rect.top)
      bottom = Math.min(bottom, rect.bottom)
    }
  }
  return [Math.ceil(left), Math.ceil(top), Math.floor(right), Math.floor(bottom)]
}
