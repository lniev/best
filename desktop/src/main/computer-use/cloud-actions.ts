import { randomUUID } from 'node:crypto'
import {
  cloudComputerActionSchema,
  cloudComputerResultSchema,
  type CloudComputerAction,
  type CloudComputerResult,
} from '@best/contracts'
import type { ComputerUseSession } from './provider'

type Raw = Awaited<ReturnType<ComputerUseSession['call']>>
type Image = NonNullable<CloudComputerResult['image']>
type Json = Record<string, unknown>

const HEAD: Record<string, string> = { 'image/png': 'iVBORw0KGgo', 'image/jpeg': '/9j/', 'image/webp': 'UklGR' }
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2028\u2029]/u
const PATH = /(?:~\/|\/(?:Users|home|var|private|tmp|Volumes|Applications|Library|System|opt|etc)\/)[^\s"'<>]*/g
const FAIL = '云端电脑操作失败，请稍后重试。'
const UNCERTAIN = '执行结果不确定，请先重新观察，不要重试该动作。'
const BLOCKED: Record<string, string> = {
  locked: '电脑当前已被占用或未解锁，请稍后重试。',
  apps: '未找到唯一匹配的运行中应用，请先重新列出窗口。',
  window: '目标窗口已不存在，请重新列出该应用的窗口。',
  gone: '目标窗口已过期，请重新列出该应用的窗口。',
  failed: FAIL,
  dispatch: UNCERTAIN,
  keyboard: '该应用存在多个窗口或目标窗口不在屏幕上，无法发送键盘输入；请关闭多余窗口，或改用控件操作。',
}
const NOTE: Record<string, string> = {
  windows: '列出目标应用的窗口',
  observe: '读取目标窗口的辅助功能信息',
  screenshot: '截取目标窗口',
  invoke: '点击目标窗口的界面元素',
  click: '点击目标窗口',
  type: '向目标窗口输入文本',
  press: '向目标窗口发送按键',
  scroll: '滚动目标窗口',
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`)
const clean = (value: string): string =>
  [...value.replace(PATH, '[已隐藏路径]').replace(/\r\n?/g, '\n')]
    .filter((c) => c === '\n' || c === '\t' || !UNSAFE.test(c))
    .join('')

const json = (raw: Raw): Json | undefined => {
  const block = raw.content.find((b) => b.type === 'text')
  if (!block || block.type !== 'text') return undefined
  try {
    const value: unknown = JSON.parse(block.text.trim())
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : undefined
  } catch {
    return undefined
  }
}

const image = (raw: Raw): Image | undefined => {
  const b = raw.content.find((x) => x.type === 'image')
  if (b?.type !== 'image' || typeof b.data !== 'string') return undefined
  const head = HEAD[b.mimeType]
  if (!head || b.data.length > 6 * 1024 * 1024 || !b.data.startsWith(head)) return undefined
  const parsed = cloudComputerResultSchema.safeParse({ ok: true, text: '', image: { mimeType: b.mimeType, data: b.data } })
  return parsed.success ? parsed.data.image : undefined
}

const finish = (ok: boolean, text: string, pic?: Image): CloudComputerResult => {
  const parsed = cloudComputerResultSchema.safeParse(ok && pic ? { ok: true, text, image: pic } : { ok, text })
  if (parsed.success) return parsed.data
  if (ok && pic) {
    const plain = cloudComputerResultSchema.safeParse({ ok: true, text: cut(text, 300) })
    if (plain.success) return plain.data
  }
  return { ok: false, text: FAIL }
}
const fail = (text: string): CloudComputerResult => finish(false, text)
const sized = (w: unknown, h: unknown): { width: number; height: number } | undefined =>
  typeof w === 'number' && typeof h === 'number' && Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0
    ? { width: w, height: h }
    : undefined

function buildProgram(binding: string, action: CloudComputerAction): string {
  return String.raw`var ${binding};
await (async () => {
const p = ${JSON.stringify(action)};
const s = (${binding} ??= {});
const send = (r) => inspect(JSON.stringify(r));
const apps = async () => await cua.listApps() ?? [];
try {
if ((await cua.getCapabilities())?.sessionLocked !== false) return send({ error: 'locked' });
if (p.action === 'windows') {
  s.app = null; s.win = null; s.ids = []; s.name = ''; s.pid = null; s.appId = '';
  const hits = (await apps()).filter((a) => a?.isRunning === true && a.id != null &&
    (a.id === p.app || a.displayName === p.app || a.identity === p.app));
  if (hits.length !== 1) return send({ error: 'apps' });
  const hit = hits[0], app = await cua.getApp(hit.id);
  if (!app) return send({ error: 'apps' });
  s.app = app; s.name = p.app; s.pid = hit.pid; s.appId = hit.id;
  const list = (await app.getWindows() ?? [])
    .filter((w) => w?.isOnScreen === true && typeof w.windowId === 'string' && w.windowId.length > 0)
    .slice(0, 32)
    .map((w) => ({ windowId: w.windowId, title: String(w.title ?? '').slice(0, 200), isOnScreen: true }));
  s.ids = list.map((w) => w.windowId);
  return send({ windows: list });
}
if (!s.app || s.name !== p.app || !s.ids.includes(p.windowId)) return send({ error: 'window' });
if (!(await s.app.getWindows() ?? []).some((w) => w.windowId === p.windowId && w.isOnScreen === true)) {
  s.win = null; s.ids = []; return send({ error: 'window' });
}
const alive = (await apps()).some((a) => a?.isRunning === true && a.id === s.appId && a.pid === s.pid);
if (!alive) return send({ error: 'gone' });
if (s.win?.windowId !== p.windowId) s.win = await s.app.getWindow(p.windowId);
const win = s.win;
if (!win || String(win.windowId) !== String(p.windowId)) return send({ error: 'window' });
const ax = async () => (await win.getAccessibilityTree({ showDiff: false, maxElements: 160 })).slice(0, 8000);
if (p.action === 'observe') return send({ ax: await ax() });
if (p.action === 'screenshot') {
  const img = await win.getScreenshot();
  inspect(img);
  return send({ width: img.width, height: img.height });
}
let r;
try {
  if (p.action === 'invoke') r = await win.invoke(p.elementId);
  else if (p.action === 'click') r = await win.click([p.x, p.y]);
  else if (p.action === 'type' || p.action === 'press') {
    const ws = (await s.app.getWindows()) ?? [];
    const shown = ws.filter((w) => w?.isOnScreen === true);
    const titled = ws.filter((w) => String(w?.title ?? '').trim().length > 0);
    const one = shown.length === 1 && shown[0]?.windowId === p.windowId &&
      titled.every((w) => w.windowId === p.windowId);
    if (!one) return send({ error: 'keyboard' });
    r = p.action === 'type' ? await s.app.typeText(p.text) : await s.app.pressKey(p.key);
  }
  else if (p.action === 'scroll') r = await win.scroll({
    x: 500, y: 500, deltaLinesX: 0, deltaLinesY: (p.direction === 'up' ? 1 : -1) * (p.amount ?? 3), normalized: true });
  else return send({ error: 'failed' });
} catch { return send({ error: 'dispatch' }); }
if (r?.dispatched !== true) return send({ error: 'dispatch' });
let tree = null;
try { tree = await ax(); } catch {}
send({ dispatched: true, ax: tree });
return;
} catch { return send({ error: 'failed' }); }
})()`
}

export function createCloudActions(
  call: ComputerUseSession['call'],
): (action: CloudComputerAction, signal: AbortSignal) => Promise<CloudComputerResult> {
  const binding = `best${randomUUID().replaceAll('-', '')}`
  let busy = false
  let currentApp = ''
  let listed = new Set<string>()
  let currentWindow = ''
  let observed = ''
  let shot: { width: number; height: number } | undefined
  const hasElement = (ax: string, id: string): boolean =>
    ax.split(/\r?\n/).some((line) => {
      const m = /^[ \t]*(?:- )?(?:\[(\d+)\]|(\d+)) (?=\S)/.exec(line)
      return m !== null && (m[1] ?? m[2]) === id
    })

  return async (input, signal) => {
    if (busy) return fail('已有云电脑操作正在执行，请等待完成。')
    busy = true
    const reset = () => { currentWindow = ''; observed = ''; shot = undefined }
    try {
      const parsed = cloudComputerActionSchema.safeParse(input)
      if (!parsed.success) return fail('操作请求无效。')
      const p = parsed.data
      if (p.action === 'type' && /[\p{Cc}\u2028\u2029]/u.test(p.text ?? '')) {
        return fail('输入内容包含不允许的控制字符。')
      }
      if (signal.aborted) { listed.clear(); reset(); return fail('电脑操作已取消。') }
      const mode = p.action
      if (mode === 'windows') {
        currentApp = p.app
        listed = new Set<string>()
        reset()
      } else {
        if (p.app !== currentApp || !p.windowId || !listed.has(p.windowId)) {
          return fail('窗口已过期或未列出，请先重新列出该应用的窗口。')
        }
        if (p.windowId !== currentWindow) { reset(); currentWindow = p.windowId }
        if (mode !== 'observe' && mode !== 'screenshot' && !observed.trim()) return fail('请先观察目标窗口再操作元素。')
        if (mode === 'invoke' && !hasElement(observed, p.elementId ?? '')) {
          return fail('目标元素不在最近一次观察结果中，请重新观察。')
        }
        if (mode === 'click' && (!shot || p.x === undefined || p.y === undefined || p.x >= shot.width || p.y >= shot.height)) {
          return fail('请先成功截图并确认点击坐标在窗口范围内。')
        }
        shot = undefined
        if (mode !== 'screenshot') observed = ''
      }
      let raw: Raw
      try {
        raw = await call('cua_run_code', { code: buildProgram(binding, p), description: NOTE[mode] }, signal)
      } catch {
        listed.clear()
        reset()
        return fail(signal.aborted ? '电脑操作已取消。' : mode === 'observe' || mode === 'screenshot' ? FAIL : UNCERTAIN)
      }
      if (signal.aborted) { listed.clear(); reset(); return fail('电脑操作已取消。') }
      const data = !raw?.isError && Array.isArray(raw.content) ? json(raw) : undefined
      if (!data || (typeof data.error === 'string' && !Object.hasOwn(BLOCKED, data.error))) {
        listed.clear()
        reset()
        if (mode === 'observe') return fail('读取目标窗口的辅助功能信息失败，请重新观察；不会自动重放该动作。')
        if (mode === 'screenshot') return fail('截取目标窗口失败，请重新观察；不会自动重放该动作。')
        return fail(UNCERTAIN)
      }
      if (typeof data.error === 'string') {
        listed.clear()
        reset()
        if (data.error === 'failed' && mode !== 'windows' && mode !== 'observe' && mode !== 'screenshot') {
          return fail(UNCERTAIN)
        }
        return fail(Object.getOwnPropertyDescriptor(BLOCKED, data.error)?.value ?? FAIL)
      }
      if (mode === 'windows') {
        if (!Array.isArray(data.windows)) { listed.clear(); reset(); return fail(FAIL) }
        const lines: string[] = []
        for (const item of data.windows.slice(0, 32)) {
          const w = item as Json | null
          if (!w || typeof w.windowId !== 'string' || !w.windowId || listed.has(w.windowId)) continue
          listed.add(w.windowId)
          const title = cut(clean(typeof w.title === 'string' ? w.title : ''), 200)
          lines.push(`${cut(clean(w.windowId), 128)} | ${title || '(无标题)'} | ${w.isOnScreen === true ? '屏幕内' : '屏幕外'}`)
        }
        return finish(true, cut(lines.length ? lines.join('\n') : '没有可见窗口。', 12_000))
      }
      if (mode === 'observe') {
        if (typeof data.ax !== 'string') { listed.clear(); reset(); return fail(FAIL) }
        observed = cut(clean(data.ax), 12_000)
        return finish(true, observed || '未返回辅助功能文本。')
      }
      if (data.dispatched === true) {
        const ax = typeof data.ax === 'string' ? cut(clean(data.ax), 12_000) : ''
        observed = ax
        shot = undefined
        const note = '操作已派发，请勿重复执行。'
        const refresh = ax ? ax : '操作后读取窗口状态失败，请勿重试该动作。'
        return finish(true, cut([note, refresh].join('\n'), 12000))
      }
      if (mode !== 'screenshot') return fail(FAIL)
      const size = sized(data.width, data.height)
      const pic = image(raw)
      if (!size || !pic) { listed.clear(); reset(); return fail('截取目标窗口失败，请重新观察；不会自动重放该动作。') }
      shot = size
      return finish(true, `窗口截图完成，尺寸 ${size.width}x${size.height}。`, pic)
    } catch {
      listed.clear()
      reset()
      return fail(FAIL)
    } finally {
      busy = false
    }
  }
}
