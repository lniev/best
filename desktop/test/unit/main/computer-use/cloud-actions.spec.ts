import { createContext, Script } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'
import type { CloudComputerAction } from '@best/contracts'
import { createCloudActions } from '../../../../src/main/computer-use/cloud-actions'
import type { ComputerUseSession } from '../../../../src/main/computer-use/provider'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const APP_ID = 'com.example.notes'
const AX_LEGACY = 'AX scope=window\n  [23] AXButton OK\n  [42] /Users/test/private.txt'
const AX = 'AX scope=window offsets=UTF-16\n- [0] AXWindow "Notes"\n  - [23] AXButton focused "OK"\n  - [42] /Users/test/private.txt'
const SHOT = { path: '/private/tmp/shot.png', width: 300, height: 200 }
const LIST = [
  { windowId: '9', appName: 'Notes', title: 'Notes', isOnScreen: true },
  { windowId: '10', appName: 'Notes', title: 'Notes', isOnScreen: true },
]
const HELPER = { windowId: 'sys-1', appName: 'Notes', title: '', isOnScreen: false }
const OFFSCREEN_TITLED = { windowId: '11', appName: 'Notes', title: 'Hidden', isOnScreen: false }
const signal = () => new AbortController().signal
type CallResult = Awaited<ReturnType<ComputerUseSession['call']>>
type Block = CallResult['content'][number]

/**
 * Local fixed-code DSH REPL: pure JS in an isolated vm context over a fake
 * device; it never reaches a real device or the host. Each call runs the whole
 * source (with the `await` before the async IIFE stripped) in the persistent
 * context, so `var` declarations are redeclared per call. `inspect` is
 * synchronous, returns nothing, and only pushes blocks; images must be
 * `{ path, width }` objects, otherwise it throws.
 */
const RUNTIME = `
var __host = globalThis.__host;
var __legacy = globalThis.__legacy;
var __rawWindows = {};
var __window = (id) => ({
  windowId: id,
  getAccessibilityTree: async () => { await Promise.resolve(); return __host('getAccessibilityTree', [id]); },
  getScreenshot: async () => { await Promise.resolve(); return __host('getScreenshot', [id]); },
  invoke: async (...args) => { await Promise.resolve(); return __host('invoke', [id, ...args]); },
  click: async (...args) => { await Promise.resolve(); return __host('click', [id, ...args]); },
  typeText: async (...args) => { await Promise.resolve(); return __host('windowTypeText', [id, ...args]); },
  pressKey: async (...args) => { await Promise.resolve(); return __host('windowPressKey', [id, ...args]); },
  scroll: async (...args) => { await Promise.resolve(); return __host('scroll', [id, ...args]); },
});
var __app = {
  getWindows: async () => { await Promise.resolve(); return __host('getWindows', []); },
  getWindow: async (id) => {
    await Promise.resolve();
    __host('getWindow', [id]);
    return __legacy ? __rawWindows[id] : __window(id);
  },
  typeText: async (...args) => { await Promise.resolve(); return __host('typeText', args); },
  pressKey: async (...args) => { await Promise.resolve(); return __host('pressKey', args); },
};
var cua = {
  getCapabilities: async () => { await Promise.resolve(); return { sessionLocked: false }; },
  listApps: async () => { await Promise.resolve(); return __host('listApps', []); },
  getApp: async (id) => { await Promise.resolve(); return __host('getApp', [id]) === true ? __app : null; },
};
var inspect = (value) => { globalThis.__inspect(value); };
globalThis.__rawWindows = __rawWindows;
`

function createDsh(options: { failShot?: () => boolean; tree?: () => string; legacy?: boolean; single?: boolean; failTree?: () => boolean; helpers?: boolean; offscreenTitled?: boolean } = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = []
  const hidden = new Set<string>()
  let blocks: Block[] = []
  const record = (op: string, args: unknown[]): unknown => {
    calls.push({ op, args })
    if (op === 'listApps') return [{ id: APP_ID, displayName: 'Notes', identity: APP_ID, isRunning: true }]
    if (op === 'getApp') return args[0] === APP_ID
    if (op === 'getAccessibilityTree') {
      if (options.failTree?.()) throw new Error('AX /private/tmp/x failed')
      return options.tree ? options.tree() : AX
    }
    if (op === 'getScreenshot') {
      if (options.failShot?.()) {
        throw new Error('screenshot /private/tmp/shot.png failed\n    at secret (/Users/test/private.txt:1:1)')
      }
      return { ...SHOT }
    }
    if (op === 'getWindows') {
      const base = (options.single ? LIST.slice(0, 1) : LIST)
        .filter((w) => !hidden.has(w.windowId))
        .map((w) => ({ ...w }))
      if (options.helpers) base.unshift({ ...HELPER })
      if (options.offscreenTitled) base.push({ ...OFFSCREEN_TITLED })
      return base
    }
    if (op === 'getWindow') return undefined
    return { dispatched: true }
  }
  const host = {
    __host: record,
    __inspect: (value: unknown) => {
      if (typeof value === 'string') {
        blocks.push({ type: 'text', text: value })
        return
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('inspect: unsupported value')
      }
      const image = value as { path?: unknown; width?: unknown }
      if (typeof image.path !== 'string' || typeof image.width !== 'number') {
        throw new Error('inspect: image must have path and width')
      }
      blocks.push({ type: 'image', mimeType: 'image/png', data: PNG })
    },
  }
  const context = createContext({ ...host, __legacy: options.legacy === true })
  new Script(RUNTIME, { filename: 'dsh-runtime.js' }).runInContext(context)
  const rawWindows = (context as unknown as { __rawWindows: Record<string, unknown> }).__rawWindows
  rawWindows['9'] = options.legacy
    ? {
        windowId: '9',
        getAccessibilityTree: async () => {
          if (options.failTree?.()) throw new Error('AX failed')
          return options.tree ? options.tree() : AX
        },
        getScreenshot: async () => ({ ...SHOT }),
        invoke: async (...args: unknown[]) => record('invoke', ['9', ...args]),
        click: async (...args: unknown[]) => record('click', ['9', ...args]),
        typeText: async (...args: unknown[]) => record('typeText', ['9', ...args]),
        pressKey: async (...args: unknown[]) => record('pressKey', ['9', ...args]),
        scroll: async (...args: unknown[]) => record('scroll', ['9', ...args]),
      }
    : undefined

  const call: ComputerUseSession['call'] = async (_name, args) => {
    const source = String(args.code)
    blocks = []
    await new Script(source.replace(/\bawait\s+(?=\(async \(\) => \{)/, ''), {
      filename: 'dsh-template.js',
    }).runInContext(context)
    return { content: [...blocks] }
  }
  return { call, calls, hidden }
}

const APP = 'Notes'
const act = (dsh: ReturnType<typeof createDsh>) => createCloudActions(dsh.call)
const run = (actions: ReturnType<typeof act>, action: CloudComputerAction) => actions(action, signal())

describe('createCloudActions', () => {
  it('rejects malformed fields, paths, chords and unknown actions before DSH', async () => {
    const call = vi.fn<ComputerUseSession['call']>()
    const actions = createCloudActions(call)
    const bad = [
      { action: 'windows', app: APP, extra: 1 },
      { action: 'windows', app: '/Users/test/Notes' },
      { action: 'windows', app: 'Notes', windowId: '9' },
      { action: 'press', app: APP, windowId: '9', key: 'Cmd+Q' },
      { action: 'press', app: APP, windowId: '9', key: 'cmd' },
      { action: 'format', app: APP },
      { action: 'tap', app: APP, windowId: '9' },
      { action: 'type', app: APP, windowId: '9', text: 'a\nb' },
    ] as unknown as CloudComputerAction[]
    for (const action of bad) {
      const result = await actions(action, signal())
      expect(result.ok).toBe(false)
      expect(result.image).toBeUndefined()
    }
    expect(call).not.toHaveBeenCalled()
  })

  it('runs windows through type on the fake device and keeps injected text as data', async () => {
    const dsh = createDsh({ single: true })
    const actions = act(dsh)
    const text = '`a` "$&" $\' $1 \'x\' "q" ; ({}); // ${a} \\ `'
    const flow: CloudComputerAction[] = [
      { action: 'windows', app: APP },
      { action: 'observe', app: APP, windowId: '9' },
      { action: 'invoke', app: APP, windowId: '9', elementId: '23' },
      { action: 'screenshot', app: APP, windowId: '9' },
      { action: 'click', app: APP, windowId: '9', x: 100, y: 120 },
      { action: 'press', app: APP, windowId: '9', key: 'Return' },
      { action: 'scroll', app: APP, windowId: '9', direction: 'down', amount: 2 },
      { action: 'type', app: APP, windowId: '9', text },
    ]
    const results = []
    for (const step of flow) results.push(await run(actions, step))
    for (const result of results) expect(result.ok).toBe(true)

    expect(results[0].text).toContain('9')
    expect(results[0].text).not.toContain('10')
    expect(results[1].text).toContain('23')
    expect(results[1].text).not.toContain('/Users/test')
    expect(results[3].image).toEqual({ mimeType: 'image/png', data: PNG })
    for (const i of [2, 4, 5, 6, 7]) expect(results[i].image).toBeUndefined()

    const WRITES = ['invoke', 'click', 'pressKey', 'scroll', 'typeText']
    const ops = dsh.calls.map((c) => c.op).filter((op) => WRITES.includes(op))
    expect(ops).toEqual(WRITES)
    expect(dsh.calls.filter((c) => c.op === 'getWindows')).toHaveLength(flow.length + 2)
    expect(dsh.calls.filter((c) => c.op === 'getApp')).toHaveLength(1)
    expect(dsh.calls.filter((c) => c.op === 'getWindow')).toHaveLength(1)
    expect(dsh.calls.filter((c) => c.op === 'getAccessibilityTree')).toHaveLength(WRITES.length + 1)
    expect(dsh.calls.filter((c) => c.op === 'getScreenshot')).toHaveLength(1)
    // invoke: uses the tree read by observe before dispatch (not re-fetched), then refreshed AX only.
    const invokeAt = dsh.calls.findIndex((c) => c.op === 'invoke')
    expect(dsh.calls.slice(0, invokeAt).filter((c) => c.op === 'getAccessibilityTree')).toHaveLength(1)
    expect(results[2].text).toContain('23')
    expect(results[2].text).toContain('42')
    expect(dsh.calls.filter((c) => c.op === 'typeText')).toEqual([{ op: 'typeText', args: [text] }])
    expect(dsh.calls.filter((c) => c.op === 'click').map((c) => c.args)).toEqual([['9', [100, 120]]])
    expect(dsh.calls.filter((c) => c.op === 'pressKey').map((c) => c.args)).toEqual([['Return']])
    expect(dsh.calls.filter((c) => c.op === 'invoke').map((c) => c.args)).toEqual([['9', '23']])
    expect(dsh.calls.filter((c) => c.op === 'scroll').map((c) => c.args)).toEqual([
      ['9', { x: 500, y: 500, deltaLinesX: 0, deltaLinesY: -2, normalized: true }],
    ])
  })

  it('refuses actions without windows, unlisted windows, before observe, and stale handles', async () => {
    const dsh = createDsh()
    let actions = act(dsh)
    const deny = async (action: CloudComputerAction) => expect((await run(actions, action)).ok).toBe(false)

    await deny({ action: 'observe', app: APP, windowId: '9' })
    await deny({ action: 'invoke', app: APP, windowId: '9', elementId: '23' })
    await deny({ action: 'type', app: APP, windowId: '9', text: 'hi' })
    expect(dsh.calls).toEqual([])

    await run(actions, { action: 'windows', app: APP })
    let before = dsh.calls.length
    await deny({ action: 'observe', app: APP, windowId: 'missing' })
    await deny({ action: 'observe', app: 'Terminal', windowId: '9' })
    await deny({ action: 'invoke', app: APP, windowId: '9', elementId: '23' })
    expect(dsh.calls.length).toBe(before)

    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    await run(actions, { action: 'screenshot', app: APP, windowId: '10' })
    before = dsh.calls.length
    await deny({ action: 'type', app: APP, windowId: '9', text: 'hi' })
    await deny({ action: 'invoke', app: APP, windowId: '10', elementId: '23' })
    expect(dsh.calls.length).toBe(before)

    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    await run(actions, { action: 'windows', app: 'Terminal' })
    before = dsh.calls.length
    await deny({ action: 'type', app: APP, windowId: '10', text: 'hi' })
    expect(dsh.calls.length).toBe(before)

    // A fresh action session (new turn) loses all handles.
    actions = act(dsh)
    before = dsh.calls.length
    await deny({ action: 'screenshot', app: APP, windowId: '9' })
    await deny({ action: 'click', app: APP, windowId: '9', x: 1, y: 1 })
    expect(dsh.calls.length).toBe(before)

    await deny({ action: 'observe', app: APP, windowId: '9' })
    await deny({ action: 'press', app: APP, windowId: '9', key: 'Return' })
    expect(dsh.calls.length).toBe(before)
  })

  it('refuses click without a screenshot and invocation of unobserved AX elements', async () => {
    const dsh = createDsh()
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    const before = dsh.calls.length
    expect((await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '999' })).ok).toBe(false)
    expect((await run(actions, { action: 'click', app: APP, windowId: '9', x: 10, y: 10 })).ok).toBe(false)
    expect(dsh.calls.length).toBe(before)
  })

  it('accepts the real DSH 0.4.0-rc.1 AX format with "- [n]" prefixes', async () => {
    let tree = AX
    const dsh = createDsh({ tree: () => tree })
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    const invoked = await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '23' })
    expect(invoked.ok).toBe(true)
    expect(dsh.calls.filter((c) => c.op === 'invoke').map((c) => c.args)).toEqual([['9', '23']])
    // exact numbering only: 2 must not match 23, 230 or 99
    expect((await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '2' })).ok).toBe(false)
    expect((await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '230' })).ok).toBe(false)
  })

  it('still accepts the legacy "[n]" AX format without the dash', async () => {
    const dsh = createDsh({ tree: () => AX_LEGACY })
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    const invoked = await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '42' })
    expect(invoked.ok).toBe(true)
    expect(dsh.calls.filter((c) => c.op === 'invoke').map((c) => c.args)).toEqual([['9', '42']])
  })

  it('type and press use the selected app surface, never the raw window handle', async () => {
    const dsh = createDsh({ legacy: true, single: true })
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    for (const action of [
      { action: 'type', app: APP, windowId: '9', text: 'hello' },
      { action: 'press', app: APP, windowId: '9', key: 'Return' },
    ] as CloudComputerAction[]) {
      expect((await run(actions, action)).ok).toBe(true)
    }
    expect(dsh.calls.filter((c) => c.op === 'typeText')).toEqual([{ op: 'typeText', args: ['hello'] }])
    expect(dsh.calls.filter((c) => c.op === 'pressKey')).toEqual([{ op: 'pressKey', args: ['Return'] }])
  })

  it('never re-dispatches or re-screenshots after a write, even when the AX refresh fails', async () => {
    let failing = false
    const dsh = createDsh({ failTree: () => failing })
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    await run(actions, { action: 'screenshot', app: APP, windowId: '9' })
    failing = true
    const result = await run(actions, { action: 'click', app: APP, windowId: '9', x: 50, y: 50 })
    expect(result.ok).toBe(true)
    expect(result.image).toBeUndefined()
    expect(result.text).toContain('请勿重试')
    expect(dsh.calls.filter((c) => c.op === 'click')).toHaveLength(1)
    expect(dsh.calls.filter((c) => c.op === 'getScreenshot')).toHaveLength(1)
    expect(result.text).not.toMatch(/\/Users|\/private|\bat \S+/)
    // no screenshot was taken after the write, so click again is refused
    expect((await run(actions, { action: 'click', app: APP, windowId: '9', x: 60, y: 60 })).ok).toBe(false)
    expect(dsh.calls.filter((c) => c.op === 'click')).toHaveLength(1)
  })

  it('rejects keyboard input when the app has multiple windows, without affecting window actions', async () => {
    const dsh = createDsh()
    const actions = act(dsh)
    for (const action of [
      { action: 'type', app: APP, windowId: '9', text: 'hello' },
      { action: 'press', app: APP, windowId: '10', key: 'Return' },
    ] as CloudComputerAction[]) {
      await run(actions, { action: 'windows', app: APP })
      await run(actions, { action: 'observe', app: APP, windowId: action.windowId })
      const result = await run(actions, action)
      expect(result.ok).toBe(false)
      expect(result.text).toContain('关闭多余窗口')
      expect(result.image).toBeUndefined()
    }
    expect(dsh.calls.filter((c) => c.op === 'typeText')).toHaveLength(0)
    expect(dsh.calls.filter((c) => c.op === 'pressKey')).toHaveLength(0)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    const click = await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '23' })
    expect(click.ok).toBe(true)
    expect(dsh.calls.filter((c) => c.op === 'invoke')).toHaveLength(1)
  })

  it('ignores off-screen untitled helper windows in listing and keyboard input', async () => {
    const dsh = createDsh({ single: true, helpers: true })
    const actions = act(dsh)
    const listed = await run(actions, { action: 'windows', app: APP })
    expect(listed.ok).toBe(true)
    expect(listed.text).toContain('9')
    expect(listed.text).not.toContain('sys-1')
    expect(listed.text).not.toContain('10')
    const observed = await run(actions, { action: 'observe', app: APP, windowId: '9' })
    expect(observed.ok).toBe(true)
    const typed = await run(actions, { action: 'type', app: APP, windowId: '9', text: 'hello' })
    expect(typed.ok).toBe(true)
    const pressed = await run(actions, { action: 'press', app: APP, windowId: '9', key: 'Return' })
    expect(pressed.ok).toBe(true)
    expect(dsh.calls.filter((c) => c.op === 'typeText')).toEqual([{ op: 'typeText', args: ['hello'] }])
    expect(dsh.calls.filter((c) => c.op === 'pressKey')).toEqual([{ op: 'pressKey', args: ['Return'] }])
  })

  it('still rejects keyboard input when another titled window exists off-screen', async () => {
    const dsh = createDsh({ single: true, helpers: true, offscreenTitled: true })
    const actions = act(dsh)
    const listed = await run(actions, { action: 'windows', app: APP })
    expect(listed.ok).toBe(true)
    expect(listed.text).not.toContain('11')
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    const typed = await run(actions, { action: 'type', app: APP, windowId: '9', text: 'hello' })
    expect(typed.ok).toBe(false)
    expect(typed.text).toContain('关闭多余窗口')
    expect(dsh.calls.filter((c) => c.op === 'typeText')).toHaveLength(0)
  })

  it('reports observe and screenshot failures as observation failures, not uncertain results', async () => {
    let failTree = true
    let failShot = true
    const dsh = createDsh({ failTree: () => failTree, failShot: () => failShot })
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    const observed = await run(actions, { action: 'observe', app: APP, windowId: '9' })
    expect(observed.ok).toBe(false)
    expect(observed.text).not.toContain('执行结果不确定')
    expect(observed.text).not.toContain('请重试')
    failTree = false
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    const shot = await run(actions, { action: 'screenshot', app: APP, windowId: '9' })
    expect(shot.ok).toBe(false)
    expect(shot.text).not.toContain('执行结果不确定')
    expect(shot.text).not.toContain('请重试')
    expect(dsh.calls.filter((c) => c.op === 'getScreenshot')).toHaveLength(1)
  })

  it('a provider failure message must not leak paths or stack frames', async () => {
    // A provider failure message must not leak paths or stack frames.
    const leaky = vi.fn<ComputerUseSession['call']>(async () => ({
      isError: true,
      content: [
        { type: 'text', text: 'boom /private/tmp/file\n at foo (/Users/test/foo.ts:10)' },
        { type: 'image', mimeType: 'image/png', data: PNG },
      ],
    }))
    const leakActions = createCloudActions(leaky)
    const leak = await run(leakActions, { action: 'windows', app: APP })
    expect(leak.ok).toBe(false)
    expect(leak.image).toBeUndefined()
    expect(leak.text).not.toMatch(/\/private|\/Users|boom|at foo/)
  })

  it('refuses press when the window closes after observe', async () => {
    const dsh = createDsh()
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    dsh.hidden.add('9')
    const result = await run(actions, { action: 'press', app: APP, windowId: '9', key: 'Return' })
    expect(result.ok).toBe(false)
    expect(dsh.calls.filter((c) => c.op === 'pressKey')).toHaveLength(0)
  })

  it('refuses click, press, type and scroll on a listed window that was only screenshotted', async () => {
    const dsh = createDsh()
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    const shot = await run(actions, { action: 'screenshot', app: APP, windowId: '9' })
    expect(shot.ok).toBe(true)
    const writes = ['click', 'press', 'type', 'scroll']
    const before = dsh.calls.length
    for (const action of [
      { action: 'click', app: APP, windowId: '9', x: 10, y: 10 },
      { action: 'press', app: APP, windowId: '9', key: 'Return' },
      { action: 'type', app: APP, windowId: '9', text: 'hi' },
      { action: 'scroll', app: APP, windowId: '9', direction: 'down', amount: 1 },
    ] as CloudComputerAction[]) {
      const result = await run(actions, action)
      expect(result.ok).toBe(false)
      expect(result.image).toBeUndefined()
    }
    expect(dsh.calls.length).toBe(before)
    expect(dsh.calls.filter((c) => writes.some((op) => op === c.op))).toHaveLength(0)
  })

  it('rejects stale AX elements after the tree changes', async () => {
    let tree = AX
    const dsh = createDsh({ tree: () => tree })
    const actions = act(dsh)
    await run(actions, { action: 'windows', app: APP })
    await run(actions, { action: 'observe', app: APP, windowId: '9' })
    tree = AX.replace('[23]', '[54]')
    const changed = await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '23' })
    expect(changed.ok).toBe(true)
    expect(changed.text).toContain('[54]')
    expect(changed.text).not.toContain('[23]')
    expect((await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '23' })).ok).toBe(false)
    const next = await run(actions, { action: 'invoke', app: APP, windowId: '9', elementId: '54' })
    expect(next.ok).toBe(true)
    expect(next.text).toContain('[54]')
    expect(dsh.calls.filter((c) => c.op === 'invoke')).toHaveLength(2)
  })

  it('does not call DSH when already aborted', async () => {
    const call = vi.fn<ComputerUseSession['call']>()
    const actions = createCloudActions(call)
    const controller = new AbortController()
    controller.abort()
    const result = await actions({ action: 'windows', app: APP }, controller.signal)
    expect(result.ok).toBe(false)
    expect(call).not.toHaveBeenCalled()
  })
})
