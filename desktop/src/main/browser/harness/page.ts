import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { WebContents } from 'electron'
import type { RunOptions } from '@best/browser-harness'
import type { BrowserAction } from '@best/contracts'
import type { BrowserTurn } from './backend'
import { pageExpression, runPageAction, type PageAction, type PageResult, type PageSnapshot } from '../page-actions'
import { BrowserError } from './backend'
import { EmbeddedProtocol, pageAddress, cleanText } from './protocol'
import { pointer, press } from './input'
import { upload, save, download } from './files'

// Browser Harness helpers.py _PAGE_INFO_JS (MIT). CSS coordinates and device
// pixels are intentionally distinct, including on Retina screens.
const viewport =
  '(()=>{const d=document.documentElement;return d&&JSON.stringify({url:location.href,title:document.title,w:innerWidth,h:innerHeight,sx:scrollX,sy:scrollY,pw:d.scrollWidth,ph:d.scrollHeight})})()'
type Metrics = { w: number; h: number; pw: number; ph: number; sx: number; sy: number }
const labels = { click: '点击', fill: '填写', download: '下载', upload: '上传', select: '选择', drag: '拖拽' }
const moving = new Set(['click', 'doubleClick', 'rightClick', 'hover', 'drag'])
const readOnly = new Set(['read', 'ax', 'frames', 'wait', 'verify', 'inspect', 'scroll', 'network'])

export class PageHarness {
  private readonly abort = new AbortController()
  private readonly signal: AbortSignal
  private protocol?: EmbeddedProtocol
  private epoch = 0
  private current?: PageSnapshot
  private frame?: string
  private screenshot?: string
  private needsFrame = true
  constructor(
    private wc: WebContents,
    private turn: BrowserTurn,
    private live: () => void,
  ) {
    this.signal = AbortSignal.any([turn.signal, this.abort.signal])
  }
  get version() {
    return this.epoch
  }
  reset() {
    this.epoch++
    this.needsFrame = true
    this.current = undefined
    this.frame = undefined
    this.screenshot = undefined
    this.protocol?.reset()
  }
  dispose() {
    this.abort.abort()
    this.protocol?.dispose()
    this.reset()
  }

  async connect() {
    if (!this.protocol || this.protocol.closed) {
      this.reset()
      this.protocol = new EmbeddedProtocol(this.wc, this.live)
      try {
        await this.protocol.start()
      } catch (error) {
        this.protocol.dispose()
        throw error
      }
    }
    return this.protocol
  }

  private async executeDom(action: PageAction) {
    this.live()
    const result = this.frame
      ? await this.protocol!.evaluate<PageResult>(pageExpression(action), this.frame)
      : await runPageAction(this.wc, action)
    this.live()
    if (!result?.ok) throw new BrowserError(result?.reason || '读取页面失败。')
    return result
  }

  private async read() {
    const { snapshot } = await this.executeDom({ op: 'read' })
    if (!snapshot) throw new BrowserError('页面未就绪。')
    this.current = snapshot
    this.screenshot = undefined
    return snapshot
  }
  private describe(s: PageSnapshot) {
    const elements = s.elements.map((i) => i.ref + ' [' + labels[i.kind] + '] ' + cleanText(i.label, 140)).join('\n')
    return [
      cleanText(s.title),
      pageAddress(s.url),
      '正文：' + s.text.slice(0, 2400),
      '操作元素：',
      elements || '（无）',
    ]
      .join('\n')
      .slice(0, 9100)
  }

  private async capture(protocol: EmbeddedProtocol, a: BrowserAction, check: () => void) {
    if (this.frame) throw new BrowserError('请先 read 主文档，再截取可见页面。')
    if (!this.current) await this.read()
    const { result } = await protocol.send<{ result: { value: string } }>('Runtime.evaluate', {
      expression: viewport,
      returnByValue: true,
    })
    const view: Metrics = JSON.parse(result.value)
    let rect = { x: 0, y: 0, width: view.w, height: view.h }
    let beyond = false
    if (a.ref) {
      if (!this.current) throw new BrowserError('请先 read。')
      const { inspect } = await this.executeDom({ op: 'inspect', token: this.current.token, ref: a.ref })
      if (!inspect) throw new BrowserError('无法读取元素边界。')
      rect = inspect.rect
    } else if (a.full) {
      rect = { x: 0, y: 0, width: view.pw, height: view.ph }
      beyond = true
    } else if ([a.width, a.height, a.x, a.y].some((v) => v !== undefined)) {
      if (!a.width || !a.height) throw new BrowserError('请提供 width 和 height。')
      rect = { x: a.x ?? 0, y: a.y ?? 0, width: a.width, height: a.height }
    }
    if (
      rect.x < 0 ||
      rect.y < 0 ||
      rect.width <= 0 ||
      rect.height <= 0 ||
      rect.width * rect.height > 24_000_000 ||
      rect.width > 16384 ||
      rect.height > 16384 ||
      (!beyond && (rect.x + rect.width > view.w + 1 || rect.y + rect.height > view.h + 1))
    )
      throw new BrowserError('请缩小截图区域或滚动至元素可见。')
    const { data } = await protocol.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: beyond,
      clip: {
        ...rect,
        x: rect.x + (beyond ? 0 : view.sx),
        y: rect.y + (beyond ? 0 : view.sy),
        scale: Math.min(1, 1600 / Math.max(rect.width, rect.height)),
      },
    })
    check()
    if (!data || data.length > 6 * 1024 * 1024) throw new BrowserError('截图过大，请缩小区域。')
    const bytes = Buffer.from(data, 'base64')
    // Explicitly saved screenshots remain deliverables even with a history copy.
    const prefix = a.save === true ? 'best-screenshot-' : 'best-page-'
    const path =
      !this.turn.remote && a.save !== false
        ? await save(this.turn, check, prefix + randomUUID() + '.png', bytes)
        : undefined
    if (!this.turn.remote) {
      try {
        this.turn.recordImages?.([{ data, mimeType: 'image/png' }])
      } catch {
        // 记录图像失败不影响截图结果。
      }
    }
    this.screenshot = !a.full && !a.ref && !a.width ? result.value : undefined
    const text =
      '截图 ' +
      bytes.readUInt32BE(16) +
      '×' +
      bytes.readUInt32BE(20) +
      '，视口 CSS ' +
      view.w +
      '×' +
      view.h +
      (path ? '，项目文件 ' + path : '')
    return this.turn.model?.images === false ? text : { text, image: { data, mimeType: 'image/png' } }
  }

  async run(a: BrowserAction, options?: RunOptions) {
    const { op, text } = a
    let ref = a.ref
    if (
      this.turn.task.permission === 'read-only' &&
      !readOnly.has(op) &&
      !(op === 'dialog' && (!text || text === 'status'))
    )
      throw new BrowserError('只读模式不允许此网页操作。')
    const p = await this.connect()
    const epoch = this.epoch
    const check = () => {
      this.live()
      if (epoch !== this.epoch || this.signal.aborted || p.closed)
        throw new BrowserError('页面已变化，请重新读取，不要重复提交。')
    }
    if (op === 'dialog') {
      if (!text || text === 'status') return p.pending || '没有待处理的弹窗。'
      if (!['accept', 'dismiss'].includes(text)) throw new BrowserError('请指定 accept 或 dismiss。')
      return p.answerDialog(text === 'accept')
    }
    if (p.pending) return '请先处理网页弹窗：' + p.pending
    if (op === 'response') return p.response(ref ?? '')
    if (op === 'frames') {
      this.frame = undefined
      this.current = undefined
      this.screenshot = undefined
      return p.frames()
    }
    if (op === 'ax') return p.accessibility(a.frame)
    if (op === 'read') {
      this.frame = a.frame
      this.current = undefined
      const result = this.describe(await this.read())
      check()
      return result
    }
    if (a.frame && this.frame !== a.frame) throw new BrowserError('请先在目标 frame 中 read。')
    if (op === 'screenshot') return this.capture(p, a, check)
    if (op === 'wait') {
      const condition = a.condition ?? 'text'
      if (!text?.trim() && !['idle', 'load'].includes(condition)) throw new BrowserError('请提供要等待的文字。')
      if (condition === 'text') {
        const state = this.current ?? (await this.read())
        const { found } = await this.executeDom({
          op: 'wait',
          token: state.token,
          phrase: text!.trim(),
          timeout: a.timeout ?? 5000,
        })
        check()
        if (!found) throw new BrowserError('等待超时，请检查页面。')
        return '等待成功。' + this.describe(await this.read())
      }
      const until = Date.now() + (a.timeout ?? 5000)
      do {
        check()
        let ready: boolean
        if (condition === 'idle') ready = p.idle
        else if (condition === 'load') ready = !this.wc.isLoadingMainFrame()
        else {
          const s = await this.read()
          const match = s.text.includes(text!) || s.elements.some((x) => x.label.includes(text!))
          ready = condition === 'hidden' ? !match : match
        }
        if (ready) return '等待成功。请重新读取页面获取当前引用。'
        await delay(condition === 'idle' ? 50 : 30, undefined, { signal: this.signal })
      } while (Date.now() < until)
      throw new BrowserError('等待超时，请重新观察页面。')
    }
    let snapshot = this.current ?? (await this.read())
    check()
    // Rebind a replaced control only before dispatch, never after an error
    // from a click. References cannot migrate to a different document or tab.
    if (ref && ['click', 'hover', 'press', 'fill', 'select', 'highlight'].includes(op)) {
      const previous = snapshot.elements.find((el) => el.ref === ref)
      if (previous && (await this.executeDom({ op: 'connected', ref, token: snapshot.token })).found === false) {
        const same = (el: PageSnapshot['elements'][number]) =>
          el.kind === previous.kind &&
          el.label === previous.label &&
          el.meta?.role === previous.meta?.role &&
          el.meta?.tag === previous.meta?.tag &&
          el.meta?.type === previous.meta?.type
        if (!previous.label || snapshot.elements.filter(same).length !== 1)
          throw new BrowserError('旧元素不唯一，请重新定位。')
        const fresh = await this.read()
        check()
        const next = fresh.elements.filter(same)
        if (fresh.url !== snapshot.url || next.length !== 1)
          throw new BrowserError('页面已更新，无法唯一定位该元素，请重新读取。')
        snapshot = fresh
        ref = next[0].ref
      }
    }
    const token = snapshot.token
    if (op === 'verify') {
      if (!text?.trim()) throw new BrowserError('请提供验证文字。')
      const { found } = await this.executeDom({ op, token, phrase: text })
      return found ? '验证通过：匹配可见文字。' : '验证未通过：没有找到该文字。'
    }
    if (op === 'scroll' && !ref) {
      const delta = Number(text)
      if (!Number.isInteger(delta) || !delta) throw new BrowserError('需要提供滚动像素值。')
      const result = await this.executeDom({ op, token, delta })
      if (result.snapshot) this.current = result.snapshot
      this.screenshot = undefined
      return '已滚动至 y=' + result.scroll?.y + '。' + (result.snapshot ? this.describe(result.snapshot) : '')
    }
    // A newly attached WebContentsView can lack a compositor surface while
    // its parent window is occluded. Prime it once before hit-testing. Never
    // replay a pointer action, even when its effect cannot be determined.
    if (this.needsFrame && moving.has(op)) {
      await p.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } })
      this.needsFrame = false
    }
    const item = snapshot.elements.find((e) => e.ref === ref)
    const coords = op === 'click' && !ref && a.x !== undefined && a.y !== undefined
    if (!item && !coords) throw new BrowserError('请先 read 获取当前可用的元素 ref。')
    if (coords) {
      const { result } = await p.send<{ result: { value: string } }>('Runtime.evaluate', {
        expression: viewport,
        returnByValue: true,
      })
      if (!this.screenshot || result.value !== this.screenshot) throw new BrowserError('请先获取最新视口截图。')
    }
    if (op === 'inspect') {
      const { inspect } = await this.executeDom({ op, token, ref: ref! })
      return JSON.stringify(inspect)
    }
    const confirm = async () => {
      if (options?.confirm) {
        await this.executeDom({
          op: 'checkFields',
          token,
          fields: options.confirm,
          button: options.submitLabel ? ref : undefined,
          submitLabel: options.submitLabel,
        })
        check()
      }
    }
    if (options?.submitLabel) await confirm()
    if (op === 'upload') {
      if (item?.kind !== 'upload' || this.frame) throw new BrowserError('请使用主页面的文件输入框。')
      const file = await upload(this.turn, text ?? '', this.wc.getURL(), check)
      await this.executeDom({ op, token, ref: ref!, ...file })
    } else if (
      op === 'fill' &&
      item?.kind === 'fill' &&
      (this.frame || !text || ['date', 'time', 'number', 'month', 'datetime-local'].includes(item.meta?.type ?? ''))
    ) {
      if (text === undefined) throw new BrowserError('缺少要填写的文本。')
      await this.executeDom({ op, token, ref: ref!, value: text, compact: true })
    } else if (this.frame && op === 'click' && ref) {
      await this.executeDom({ op, token, ref, compact: true })
    } else {
      if (this.frame && !['select', 'highlight'].includes(op))
        throw new BrowserError('子框架仅支持读取、点击、填写、选择和验证。')
      if (op === 'fill' && (!text || item?.kind !== 'fill')) throw new BrowserError('请选择普通文本框。')
      if (op === 'select' && !text) throw new BrowserError('请选择选项。')
      const { point } = await this.executeDom({
        op: 'target',
        token,
        intent: op,
        ref,
        text,
        ...(coords && { x: a.x, y: a.y }),
      })
      check()
      if (op === 'highlight') return '已高亮元素。'
      if (op === 'download' && point?.href) return download(this.turn, this.wc, point.href, check, this.signal)
      if (op !== 'select' && !point) throw new BrowserError('无法定位目标。')
      if (op === 'fill') await p.send('Input.insertText', { text })
      else if (op === 'press') await press(p, text ?? '')
      else if (op === 'scroll') {
        const deltaY = Number(text)
        if (!Number.isInteger(deltaY) || Math.abs(deltaY) > 10000) throw new BrowserError('无效的滚动距离。')
        await p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point!.x, y: point!.y, deltaX: 0, deltaY })
      } else if (moving.has(op)) {
        const dest =
          op === 'drag'
            ? (await this.executeDom({ op: 'target', token, ref: a.toRef, intent: 'drag' })).point
            : undefined
        if (op === 'drag' && !dest) throw new BrowserError('缺少拖动终点 toRef。')
        check()
        await pointer(p, op, point!, dest)
      } else if (op !== 'select') throw new BrowserError('不支持的操作。')
    }
    this.screenshot = undefined
    if (!options?.submitLabel) await confirm()
    if (options?.compact && !p.pending && this.epoch === epoch && !this.wc.isLoadingMainFrame()) return '已执行。'
    this.current = undefined
    if (p.pending) return '已派发，等待处理网页弹窗：' + p.pending
    if (this.epoch !== epoch || this.wc.isLoadingMainFrame()) return '已派发，页面正在切换，请重新读取并核对。'
    const after = await this.read()
    check()
    return '已执行，请核验结果。\n' + this.describe(after)
  }
}
