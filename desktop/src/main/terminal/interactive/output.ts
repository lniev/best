import { redactServiceText } from '../services/runner'

// Bounded chunk retention follows Orca's recent PTY output buffer:
// source: src/main/runtime/terminal/output/recent-pty-output-buffer.ts (Orca, MIT; see desktop/third-party/orca-LICENSE.txt).
const LIMIT = 16000
const COMPACT_AT = 1024

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:authorization|proxy-authorization|cookie|set-cookie)\b\s*[:=]/i,
  /\b(?:bearer|basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/,
  /\/\/[^\s/:@]+:[^\s/@]+@/,
]
const ASSIGN = /(?:^|[^\w-])["']?([\w-]+)["']?\s*[:=]/g
const FLAG = /(?:^|\s)--?([\w-]+)(?==|\s|$)/g
const SENSITIVE_KEY = /pass(?:word|wd)?|pwd|token|secret|credential|signature|cookie|authorization|(?:^|[-_])sig$|api[-_]?key|(?:^|[-_])key$/i
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff

const hasSensitiveKey = (pattern: RegExp, line: string): boolean => {
  pattern.lastIndex = 0
  for (let match = pattern.exec(line); match; match = pattern.exec(line)) {
    if (SENSITIVE_KEY.test(match[1])) return true
  }
  return false
}

export const redactTerminalLine = (line: string): string => {
  if (
    SENSITIVE_PATTERNS.some((pattern) => pattern.test(line)) ||
    hasSensitiveKey(ASSIGN, line) ||
    hasSensitiveKey(FLAG, line)
  ) return '[REDACTED]'
  return redactServiceText(line)
}

export class TerminalOutput {
  private chunks: string[] = []
  private headIndex = 0
  private headOffset = 0
  private totalLen = 0
  // One unfinished line; kept out of the retainer until its newline is final.
  private pending = ''
  private pendingCR = false
  // 0 ground, 1 ESC, 2 CSI, 3 OSC/DCS/string, 4 ESC inside string.
  private state = 0
  private stringKind = ''
  private privateKey = false
  private discarding = false
  private truncated = false

  append(data: string): void {
    if (data.length === 0) return
    for (let i = 0; i < data.length; i += 1) {
      const ch = data[i]
      const code = ch.charCodeAt(0)
      if (this.state === 4) {
        this.state = ch === '\\' || ch === '\u009c' ? 0 : ch === '\x1b' ? 4 : 3
        continue
      }
      if (this.state === 3) {
        if (ch === '\x1b') this.state = 4
        else if (ch === '\u009c' || (ch === '\x07' && this.stringKind === ']')) this.state = 0
        continue
      }
      if (this.state === 2) {
        if (code >= 0x40 && code <= 0x7e) { this.state = 0; continue }
        if (ch === '\x1b') { this.state = 1; continue }
        if (ch !== '\n' && ch !== '\r' && ch !== '\b') continue
        this.state = 0
      } else if (this.state === 1) {
        if (ch === '\x1b') continue
        if (ch === '[') { this.state = 2; continue }
        if (ch === ']' || ch === 'P' || ch === '^' || ch === '_' || ch === 'X') {
          this.state = 3; this.stringKind = ch; continue
        }
        if (code >= 0x20 && code <= 0x2f) continue
        this.state = 0
        if (ch !== '\n' && ch !== '\r') continue
      }
      if (ch === '\x1b') { this.state = 1; continue }
      if (ch === '\n') { this.pendingCR = false; this.finishLine(); continue }
      if (ch === '\r') { if (!this.discarding) this.pendingCR = true; continue }
      if (code === 0x9b) { this.state = 2; continue }
      if (code === 0x9d) { this.state = 3; this.stringKind = ']'; continue }
      if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
        this.state = 3; this.stringKind = ''; continue
      }
      if (ch === '\b') { if (!this.pendingCR) this.backspace(); continue }
      if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
        if (ch === '\t') this.pushChar(ch)
        continue
      }
      this.pushChar(ch)
    }
  }

  read(lines?: number): { output: string; truncated: boolean } {
    const completed = this.joinCompleted()
    const tail = this.pendingText()
    let full = completed + tail
    let truncated = this.truncated
    if (full.length > LIMIT) { full = full.slice(-LIMIT); truncated = true }
    if (full.length > 0 && isLowSurrogate(full.charCodeAt(0))) full = full.slice(1)
    if (lines === undefined) return { output: full, truncated }
    if (lines <= 0) return { output: '', truncated: truncated || full.length > 0 }
    const view = full.endsWith('\n') ? full.slice(0, -1) : full
    let start = 0
    if (view.length > 0) {
      let cursor = view.length
      let remaining = lines
      while (cursor > 0 && remaining > 0) {
        const newline = view.lastIndexOf('\n', cursor - 1)
        if (newline === -1) break
        remaining -= 1
        if (remaining === 0) { start = newline + 1; break }
        cursor = newline
      }
    }
    return { output: full.slice(start), truncated: truncated || start > 0 }
  }

  clear(): void {
    this.chunks = []
    this.headIndex = 0
    this.headOffset = 0
    this.totalLen = 0
    this.pending = ''
    this.pendingCR = false
    this.state = 0
    this.stringKind = ''
    this.privateKey = false
    this.discarding = false
    this.truncated = false
  }
  private pushChar(ch: string): void {
    if (this.discarding) return
    if (this.pendingCR) { this.pendingCR = false; this.pending = '' }
    if (this.pending.length + ch.length > LIMIT) {
      this.pending = ''
      this.discarding = true
      this.truncated = true
      return
    }
    this.pending += ch
  }
  private backspace(): void {
    if (this.discarding || this.pending.length === 0) return
    const end = this.pending.length
    const low = this.pending.charCodeAt(end - 1)
    const previous = end > 1 ? this.pending.charCodeAt(end - 2) : 0
    const pair = low >= 0xdc00 && low <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    this.pending = this.pending.slice(0, end - (pair ? 2 : 1))
  }
  private finishLine(): void {
    const raw = this.pending
    this.pending = ''
    if (this.discarding) { this.discarding = false; return }
    const line = raw.toWellFormed()
    if (this.privateKey) {
      if (/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) this.privateKey = false
      return
    }
    if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line) && !/-----END [A-Z ]*PRIVATE KEY-----/.test(line)) {
      this.privateKey = true
    }
    this.pushLine(redactTerminalLine(line))
  }
  private pendingText(): string {
    if (this.discarding || this.privateKey) return ''
    const line = this.pending.toWellFormed()
    return line.length > 0 ? redactTerminalLine(line) : ''
  }
  private pushLine(line: string): void {
    const chunk = line + '\n'
    if (chunk.length >= LIMIT) {
      if (this.totalLen > 0 || chunk.length > LIMIT) this.truncated = true
      let tail = chunk.length > LIMIT ? chunk.slice(-LIMIT) : chunk
      if (isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1)
      this.chunks = [tail]
      this.headIndex = 0
      this.headOffset = 0
      this.totalLen = tail.length
      return
    }
    this.chunks.push(chunk)
    this.totalLen += chunk.length
    if (this.totalLen > LIMIT) {
      this.truncated = true
      while (this.totalLen > LIMIT) {
        const headRemaining = this.chunks[this.headIndex].length - this.headOffset
        const excess = this.totalLen - LIMIT
        if (headRemaining <= excess) {
          this.chunks[this.headIndex] = ''
          this.headIndex += 1
          this.headOffset = 0
          this.totalLen -= headRemaining
        } else {
          this.headOffset += excess
          this.totalLen -= excess
        }
      }
    }
    if (this.headIndex >= COMPACT_AT) {
      this.chunks = this.chunks.slice(this.headIndex)
      this.headIndex = 0
    }
  }
  private joinCompleted(): string {
    if (this.chunks.length <= this.headIndex) return ''
    if (this.chunks.length - this.headIndex > 1) {
      const retained = this.chunks.slice(this.headIndex)
      if (this.headOffset > 0) {
        retained[0] = retained[0].slice(this.headOffset)
        this.headOffset = 0
      }
      this.chunks = [retained.join('')]
      this.headIndex = 0
    } else if (this.headOffset > 0) {
      this.chunks[this.headIndex] = this.chunks[this.headIndex].slice(this.headOffset)
      this.headOffset = 0
    }
    let text = this.chunks[this.headIndex]
    if (text.length > 0 && isLowSurrogate(text.charCodeAt(0))) text = text.slice(1)
    this.chunks[this.headIndex] = text
    this.totalLen = text.length
    return text.toWellFormed()
  }
}
