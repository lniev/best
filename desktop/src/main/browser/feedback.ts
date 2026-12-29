import { randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { AgentTurn } from '@best/agent-core'
import type { SidebarBrowserCommand, SidebarBrowserState } from '@best/contracts'
import { measure } from './feedback-element'

type Feedback = NonNullable<SidebarBrowserState['feedback']>
type FeedbackResult = NonNullable<SidebarBrowserState['feedbackResult']>
type PrepareCommand = Extract<SidebarBrowserCommand, { op: 'prepareReview' }>

interface Measured {
  selector: string
  description: string
  url: string
  image?: string
  matched: boolean
}

interface Selection {
  id: string
  target: { x: number; y: number }
  url: string
  selector: string
  description: string
  image: string
}

interface Review {
  command: PrepareCommand
  selection: Selection
  expires: number
}

const REVIEW_TTL = 60_000
const HMR_WAIT = 4_000
const POLL = 250

function pageMatches(wc: Electron.WebContents, url: string) {
  return !wc.isDestroyed() && wc.getURL() === url
}

function sanitizeText(text: string) {
  return text
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .replace(/[\p{Cc}]+/gu, ' ')
    .slice(0, 4000)
}

const DIFF_STYLES: ReadonlyArray<[string, string]> = [
  ['background-color', '背景色'],
  ['color', '文字色'],
  ['border-radius', '圆角'],
  ['font-size', '字号'],
  ['padding', '内边距'],
  ['width', '宽度'],
  ['height', '高度'],
]

function diffFields(description: string) {
  const fields = new Map<string, string>()
  const styles = /样式\s+([^]*?)(?:，|$)/.exec(description)
  if (styles) {
    for (const entry of styles[1].split(';')) {
      const at = entry.indexOf(':')
      if (at <= 0) continue
      fields.set(entry.slice(0, at).trim(), entry.slice(at + 1).trim())
    }
  }
  const size = /(\d+x\d+)/.exec(description)
  if (size) fields.set('尺寸', size[1].replace('x', ' × '))
  const text = /文本\s+("(?:[^"\\]|\\.)*")/.exec(description)
  if (text) fields.set('文本', text[1])
  const tag = /标签\s+([a-z0-9-]+)/i.exec(description)
  if (tag) fields.set('标签', tag[1])
  return fields
}

// 页面描述会被网页自身样式/文本污染，展示前一律限制长度并压缩空白。
function plain(value: string, max = 120) {
  const cleaned = value
    .replace(/[\p{Cf}\p{Cs}]/gu, '')
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.length > max ? cleaned.slice(0, max) + '…' : cleaned
}

// 网页文字只作为普通文本展示，不构造链接；转义 Markdown 语法与 HTML 标签。
function inline(value: string, max = 60) {
  const cleaned = plain(value, max)
  return Array.from(cleaned, (char) =>
    '\\`*_{}[]<>()#+-.!|~&'.includes(char) ? '\\' + char : char,
  ).join('')
}

function unquote(value: string) {
  const trimmed = /^"([^]*)"$/.exec(value)
  if (!trimmed) return value
  try {
    return JSON.parse(value) as string
  } catch {
    return trimmed[1] ?? value
  }
}

function briefDiff(before: string, after: string) {
  const a = diffFields(before)
  const b = diffFields(after)
  const items: string[] = []
  const text = (v: string) => (v === undefined ? '无' : inline(unquote(v), 80))
  const oldText = a.get('文本')
  const newText = b.get('文本')
  if (oldText !== newText) items.push(`- 文字：${text(oldText ?? '')} → ${text(newText ?? '')}`)
  for (const [key, label] of DIFF_STYLES) {
    const x = a.get(key)
    const y = b.get(key)
    if (x === undefined && y === undefined) continue
    if (x === y) continue
    items.push(`- ${label}：${plain(x ?? '无', 60)} → ${plain(y ?? '无', 60)}`)
    if (items.length >= 4) break
  }
  const oldSize = a.get('尺寸')
  const newSize = b.get('尺寸')
  if (oldSize !== newSize && items.length < 4) items.push(`- 尺寸：${oldSize ?? '无'} → ${newSize ?? '无'}`)
  const oldTag = a.get('标签')
  const newTag = b.get('标签')
  if (oldTag !== newTag && items.length < 4) items.push(`- 标签：${oldTag ?? '无'} → ${newTag ?? '无'}`)
  return items.slice(0, 4)
}

function summarize(expected: string, before: Measured, after: Measured, passed: boolean) {
  const title = !expected
    ? '**自动验收 · 仅对比变化**'
    : passed
      ? '**自动验收 · 文字匹配**'
      : '**自动验收 · 文字未匹配**'
  const lines = [title, '']
  const changes = briefDiff(before.description, after.description)
  const newText = diffFields(after.description).get('文本')
  if (!expected) {
    lines.push('未填写验收要求，仅展示前后对比，请人工核对。')
    if (changes.length) lines.push('', ...changes)
    else lines.push('', '元素文本与样式未见明显变化。')
    return lines.join('\n').slice(0, 4000)
  }
  if (passed) {
    lines.push(`元素已显示「${inline(expected, 80)}」。`)
    lines.push('', '文字匹配仅确认预期文字出现，不代表样式或布局符合预期。')
    if (changes.length) lines.push('', ...changes)
  } else {
    lines.push(`**未通过**：元素未显示预期文字「${inline(expected, 80)}」。`)
    if (newText !== undefined) {
      const current = plain(unquote(newText), 80)
      if (current) lines.push('', `当前可见文字：${inline(current, 80)}`)
    }
    if (changes.length) lines.push('', ...changes)
  }
  return lines.join('\n').slice(0, 4000)
}

function dataUrl(image?: string) {
  if (!image) return ''
  return image.startsWith('data:')
    ? image
    : `data:image/jpeg;base64,${image.replace(/\s+/g, '')}`
}

function jpegBuffer(image: string) {
  const match = /^data:image\/jpeg;base64,([a-zA-Z0-9+/]+={0,2})$/.exec(image)
  if (!match) return undefined
  return Buffer.from(match[1]!, 'base64')
}

function isChildPath(root: string, file: string) {
  return !isAbsolute(file) && !file.includes('..') && !file.startsWith('/')
}

export function createFeedback(get: (pageId: string) => Electron.WebContents | undefined) {
  // Request, selection and result are bound to one page, one original URL and one factory instance.
  const selections = new Map<string, Selection>()
  const results = new Map<string, FeedbackResult>()
  const reviews = new Map<string, Review>()

  function live(pageId: string) {
    const wc = get(pageId)
    if (!wc || wc.isDestroyed()) return undefined
    return wc
  }

  async function capture(pageId: string, wc: Electron.WebContents, x: number, y: number): Promise<Feedback> {
    const id = randomUUID()
    // A new selection replaces any previous one for this page.
    selections.delete(pageId)
    results.delete(pageId)
    if (!Number.isFinite(x) || !Number.isFinite(y) || wc.isDestroyed()) {
      throw new Error('无法获取页面元素')
    }
    const url = wc.getURL()
    const measured = await measure(wc, { x, y })
    if (!pageMatches(wc, url)) throw new Error('页面已变化，请重新选择元素')
    if (!measured.selector || !measured.description) throw new Error('该元素无法用于反馈')
    const image = measured.image ? dataUrl(measured.image) : ''
    const selection: Selection = {
      id,
      target: { x, y },
      url,
      selector: measured.selector,
      description: sanitizeText(measured.description),
      image,
    }
    selections.set(pageId, selection)
    return {
      id,
      selector: selection.selector.slice(0, 512),
      description: selection.description,
      url: measured.url,
      ...(image ? { image } : {}),
    }
  }

  async function verify(pageId: string, id: string): Promise<FeedbackResult> {
    const selection = selections.get(pageId)
    const wc = live(pageId)
    if (!selection || selection.id !== id || !wc) {
      throw new Error('反馈元素已过期，请重新选择')
    }
    if (!pageMatches(wc, selection.url)) {
      selections.delete(pageId)
      results.delete(pageId)
      throw new Error('页面已变化，反馈已失效')
    }
    const measured = await measure(wc, selection.selector)
    if (!pageMatches(wc, selection.url) || !measured.selector) {
      selections.delete(pageId)
      results.delete(pageId)
      throw new Error('页面已变化，反馈已失效')
    }
    const image = measured.image ? dataUrl(measured.image) : ''
    const result: FeedbackResult = {
      description: sanitizeText(measured.description),
      ...(image || selection.image ? { image: image || selection.image } : {}),
    }
    results.set(pageId, result)
    return result
  }

  function prepare(command: PrepareCommand): void {
    const now = Date.now()
    for (const [key, review] of reviews) {
      if (review.expires <= now) reviews.delete(key)
    }
    for (const [, review] of reviews) {
      if (review.command.taskId === command.taskId) {
        throw Object.assign(new Error('该任务已存在验收请求'), { errorCode: 'REVIEW_EXISTS' })
      }
    }
    const selection = selections.get(command.pageId)
    if (!selection || selection.id !== command.id) {
      throw Object.assign(new Error('请重新选择需要验证的元素'), { errorCode: 'FEEDBACK_MISSING' })
    }
    const wc = live(command.pageId)
    if (!wc || !pageMatches(wc, selection.url)) {
      selections.delete(command.pageId)
      results.delete(command.pageId)
      throw Object.assign(new Error('页面已变化，请重新选择元素'), { errorCode: 'FEEDBACK_STALE' })
    }
    // The single-use review is keyed by the task that will run the change.
    reviews.set(randomUUID(), {
      command: { ...command, expected: sanitizeText(command.expected).slice(0, 300) },
      selection: { ...selection },
      expires: now + REVIEW_TTL,
    })
  }

  function bind(turn: AgentTurn): (() => Promise<void>) | undefined {
    const task = turn.task
    let matchedKey: string | undefined
    let review: Review | undefined
    for (const [key, candidate] of reviews) {
      if (candidate.expires <= Date.now()) {
        reviews.delete(key)
        continue
      }
      if (
        candidate.command.taskId === task.id &&
        candidate.command.projectId === task.projectId &&
        candidate.command.conversationId === task.conversationId
      ) {
        matchedKey = key
        review = candidate
        break
      }
    }
    if (!matchedKey || !review) return undefined
    // Consume immediately: a prepared review runs at most once.
    reviews.delete(matchedKey)
    const request = review.command
    const reference = review.selection
    const wc = live(request.pageId)
    if (!wc || !pageMatches(wc, reference.url)) {
      selections.delete(request.pageId)
      results.delete(request.pageId)
      return undefined
    }
    const root = turn.root

    return async () => {
      const signal = turn.signal
      try {
        if (signal.aborted) return
        const current = live(request.pageId)
        if (!current || !pageMatches(current, reference.url)) {
          turn.emit('progress', '自动验收未完成：页面已变化')
          return
        }
        const expected = request.expected.trim()
        // Wait up to a few seconds for an HMR update before measuring again.
        const deadline = Date.now() + HMR_WAIT
        let after: Measured | undefined
        while (true) {
          if (signal.aborted) return
          const page = live(request.pageId)
          if (!page || !pageMatches(page, reference.url)) {
            turn.emit('progress', '自动验收未完成：页面已变化')
            return
          }
          const currentSelection = selections.get(request.pageId)
          if (!currentSelection || currentSelection.id !== reference.id) {
            turn.emit('progress', '自动验收未完成：反馈元素已失效')
            return
          }
          turn.active()
          const measured = await measure(page, reference.selector, expected)
          if (signal.aborted) return
          if (!pageMatches(page, reference.url)) {
            turn.emit('progress', '自动验收未完成：页面已变化')
            return
          }
          if (!measured.selector) {
            if (Date.now() >= deadline) {
              turn.emit('progress', '自动验收未完成：未找到目标元素')
              return
            }
            await new Promise((resolve) => setTimeout(resolve, POLL))
            continue
          }
          after = measured
          if (after.matched || Date.now() >= deadline) break
          if (!expected && sanitizeText(after.description) !== reference.description) break
          await new Promise((resolve) => setTimeout(resolve, POLL))
        }
        if (!after || signal.aborted) return
        const finalPage = live(request.pageId)
        if (!finalPage || !pageMatches(finalPage, reference.url)) {
          turn.emit('progress', '自动验收未完成：页面已变化')
          return
        }
        const before: Measured = {
          selector: reference.selector,
          description: reference.description,
          url: reference.url,
          image: reference.image,
          matched: false,
        }
        // With an expectation only a matched result counts as passed;
        // without one the report states the observed change or that it was unverified.
        const approved = Boolean(expected) && after.matched
        const afterImage = after.image ? dataUrl(after.image) : ''
        const image = afterImage || reference.image
        results.set(request.pageId, {
          description: sanitizeText(after.description),
          ...(image ? { image } : {}),
        })
        if (!signal.aborted && turn.fileEdit && task.permission !== 'read-only') {
          const files: string[] = []
          const save = async (name: string, buffer: Buffer | undefined) => {
            if (!buffer) return
            turn.active()
            if (signal.aborted || live(request.pageId) !== wc) return
            const rel = `${name}-${randomUUID()}.jpg`
            if (!isChildPath(root, rel)) return
            await writeFile(join(root, rel), buffer, { flag: 'wx', mode: 0o600 })
            turn.fileEdit?.({ id: randomUUID(), phase: 'done', path: rel })
            files.push(rel)
          }
          await save('best-before', jpegBuffer(before.image || ''))
          await save('best-after', jpegBuffer(after.image || ''))
          if (signal.aborted) return
          turn.emit('answer', '\n\n' + summarize(expected, before, after, approved))
          return
        }
        turn.emit('answer', '\n\n' + summarize(expected, before, after, approved))
      } catch (error) {
        if (signal.aborted) return
        try {
          turn.emit('progress', '自动验收未完成：' + (error instanceof Error ? error.message : '页面检查失败'))
        } catch {
          // ignore
        }
      }
    }
  }

  function clear(pageId?: string): void {
    if (pageId) {
      selections.delete(pageId)
      results.delete(pageId)
      for (const [key, review] of reviews) {
        if (review.command.pageId === pageId) reviews.delete(key)
      }
      return
    }
    selections.clear()
    results.clear()
    reviews.clear()
  }

  return { capture, verify, prepare, clear, bind }
}
