import { afterEach, it, expect, vi } from 'vitest'
import { gestureGate } from '../../../src/preload/app-gestures'
import type { AppBox } from '../../../src/shared/plugin-app'

afterEach(() => vi.unstubAllGlobals())
function fixture(label = '查询工具') {
  const slot = {} as HTMLElement
  const state = { trusted: true, focus: true, hit: true, activated: true, active: true, ack: true }
  const owner = new AbortController()
  let keyboard!: (e: KeyboardEvent) => void
  let capture!: (e: Event) => void
  class Button {
    disabled = false
    isConnected = true
    textContent = label
    parentElement = {
      parentElement: null,
      getBoundingClientRect: () => ({ left: 4, top: 60, right: 230, bottom: 100 }),
    }
    getRootNode() {
      return root
    }
    checkVisibility() {
      return true
    }
    getBoundingClientRect() {
      return { left: 8.2, top: 47, right: 120, bottom: 112 }
    }
    contains(v: unknown) {
      return v === this
    }
  }
  const button = new Button()
  const root = {
    get activeElement() {
      return state.active ? button : undefined
    },
    querySelectorAll: () => (label === '选择' ? [{}, button] : []),
    elementFromPoint: () => button,
    addEventListener(name: string, fn: (e: Event) => void, o: { capture?: boolean }) {
      if (name === 'click' && o.capture) capture = fn
    },
  } as unknown as ShadowRoot
  class Click {
    button = 0
    detail = 1
    isTrusted = true
    clientX = 19
    clientY = 72
    eventPhase = 3
    composedPath() {
      return [button]
    }
  }
  vi.stubGlobal('HTMLButtonElement', Button)
  vi.stubGlobal('MouseEvent', Click)
  vi.stubGlobal('getComputedStyle', () => ({ overflowX: 'auto', overflowY: 'scroll' }))
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('navigator', {
    userActivation: {
      get isActive() {
        return state.activated
      },
    },
  })
  vi.stubGlobal('document', { hasFocus: () => state.focus, elementFromPoint: () => (state.hit ? slot : null) })
  const box: AppBox = [0, 50, 800, 400]
  const gate = gestureGate(
    slot,
    root,
    () => (state.ack ? box : null),
    owner.signal,
    (value) => {
      if (value) keyboard = value.key
    },
  )
  function click(edit: Partial<Click> = {}) {
    const event = Object.assign(new Click(), edit) as unknown as MouseEvent
    capture(event)
    return event
  }
  function key(type: string, key: string, repeat = false) {
    keyboard({ isTrusted: true, key, type, repeat } as KeyboardEvent)
  }
  return { owner, state, button, gate, click, key }
}
it('captures the visible clipped rectangle and consumes a source click once on its dispatch stack', () => {
  const { gate, click } = fixture()
  click()
  expect(gate.take('sources')).toEqual({ via: 'mouse', button: [9, 60, 120, 100] })
  expect(() => gate.take('sources')).toThrow()
  click({ eventPhase: 0 })
  expect(() => gate.take('sources')).toThrow()
})
it.each(['focus', 'hit', 'activated', 'ack'] as const)('requires %s at the moment of activation', (reason) => {
  const { gate, click, state } = fixture()
  state[reason] = false
  click()
  expect(() => gate.take('sources')).toThrow()
})
it('rejects clicks outside the scroll clip, non-primary, repeated and synthetic clicks', () => {
  const { gate, click, button } = fixture()
  for (const edit of [{ clientY: 58 }, { clientX: 120 }, { isTrusted: false }, { button: 2 }, { detail: 2 }]) {
    click(edit)
    expect(() => gate.take('sources')).toThrow()
  }
  button.disabled = true
  click()
  expect(() => gate.take('sources')).toThrow()
})
it('binds selection to the same event, action, tool index and original lifetime', () => {
  const { gate, click, owner } = fixture('选择')
  const first = click()
  expect(() => gate.take('input', first, 0)).toThrow()
  click()
  expect(() => gate.take('input', first, 1)).toThrow()
  expect(() => gate.take('allow', click())).toThrow()
  expect(gate.take('input', click(), 1).via).toBe('mouse')
  const last = click()
  owner.abort()
  expect(() => gate.take('input', last, 1)).toThrow()
})
it('pairs Enter and Space with the focused original button and disallows key auto-repeat', () => {
  const { gate, click, key, state } = fixture('拒绝')
  const press = () => gate.take('deny', click({ detail: 0 }))
  expect(press).toThrow()
  key('keydown', 'Enter', true)
  expect(press).toThrow()
  key('keydown', 'Enter')
  expect(press().via).toBe('Enter')
  key('keydown', ' ')
  expect(press).toThrow()
  key('keydown', ' ')
  key('keyup', ' ')
  expect(press().via).toBe(' ')
  key('keydown', 'Enter')
  state.active = false
  expect(press).toThrow()
})
