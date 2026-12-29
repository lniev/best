/**
 * 把 DSH 的英文授权申请转成固定的中文提示。
 * 应用申请支持两种首行：
 * - 兼容原有英文首行 `Allow computer use to launch if needed, read, capture, and control <name>?`，仅临时授权；
 * - `BEST_CUA_APP_V1 <JSON>`（运行时装配时注入），严格字段校验 name / id / path，
 *   仅当 id（小写 64 hex）与 path（绝对路径且无控制字符）均合法时才产生 subjectId（sha256(JSON.stringify([id, path]))）用于持久化授权。
 * 全局键盘鼠标申请保留原有英文问题并固定 subjectId: 'input'，独立授权。
 * 持久化依据是 subject.subjectId 是否存在；无合法身份时不产生 subjectId（仅临时授权），也不向页面暴露原始 id/path。
 */

import { createHash } from 'node:crypto'

const LAUNCH = /^Allow computer use to launch if needed, read, capture, and control (.+)\?$/
const INPUT = 'Allow the agent to directly control your keyboard and mouse?'
const SESSION_LABEL = 'Allow for this session'
const CUA_APP_PREFIX = 'BEST_CUA_APP_V1'
const INPUT_SUBJECT_ID = 'input'
const MAX_MESSAGE = 8192
const MAX_SUBJECT = 200
const APP_ID = /^[0-9a-f]{64}$/
const MAX_PATH = 4096

export type ConsentSubject =
  | { kind: 'app'; label: string; app: string; subjectId?: string }
  | { kind: 'input'; label: string; subjectId: 'input' }

type AdaptedPayload = { name: string; id: unknown; path: unknown }

export function consentSubject(message: string, labels: readonly string[]): ConsentSubject | undefined {
  if (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE) return undefined
  if (!Array.isArray(labels) || labels.length < 2 || labels.length > 8) return undefined
  if (labels.some((label) => typeof label !== 'string' || !label)) return undefined
  if (new Set(labels).size !== labels.length) return undefined
  if (!labels.includes(SESSION_LABEL)) return undefined
  const first = message.split(/\r?\n/, 1)[0]?.trimEnd() ?? ''
  if (first === INPUT) return { kind: 'input', label: '全局键盘与鼠标控制', subjectId: INPUT_SUBJECT_ID }
  const adapted = first.startsWith(`${CUA_APP_PREFIX} `) ? first.slice(CUA_APP_PREFIX.length + 1) : undefined
  if (adapted !== undefined) {
    const payload = parseAdaptedPayload(adapted)
    if (payload === undefined) return undefined
    const app = cleanSubject(payload.name)
    if (app === '') return undefined
    const subjectId = persistentSubjectId(payload)
    return subjectId === undefined
      ? { kind: 'app', label: `应用「${app}」`, app }
      : { kind: 'app', label: `应用「${app}」`, app, subjectId }
  }
  const raw = LAUNCH.exec(first)?.[1]
  if (raw === undefined) return undefined
  const app = cleanSubject(raw)
  if (app === '') return undefined
  return { kind: 'app', label: `应用「${app}」`, app }
}

export function consentText(subject: ConsentSubject, canRemember = false): string {
  if (subject.kind === 'input') return '允许 Agent 在本轮控制系统键盘和鼠标吗？这可能影响其他窗口。'
  return canRemember
    ? `允许 Agent 启动、查看和操作应用「${subject.app}」吗？`
    : `允许 Agent 在本轮启动、查看和操作应用「${subject.app}」吗？`
}

/**
 * 严格解析首行 JSON：必须是普通对象，恰含 name / id / path 三个自有字段（缺失或多余均拒绝），
 * name 必须为字符串；id / path 为 unknown，由 persistentSubjectId 判定合法性（非法时仅临时授权）。
 */
function parseAdaptedPayload(text: string): AdaptedPayload | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
  const keys = Object.getOwnPropertyNames(parsed)
  if (keys.length !== 3 || !keys.includes('name') || !keys.includes('id') || !keys.includes('path')) return undefined
  const own = parsed as { name?: unknown; id?: unknown; path?: unknown }
  if (typeof own.name !== 'string') return undefined
  return { name: own.name, id: own.id, path: own.path }
}

/** id/path 均合法时返回 sha256(JSON.stringify([id, path]))，否则返回 undefined（仅临时授权）。 */
function persistentSubjectId(payload: AdaptedPayload): string | undefined {
  const { id, path } = payload
  if (typeof id !== 'string' || !APP_ID.test(id)) return undefined
  if (typeof path !== 'string' || !isSafeAbsolutePath(path)) return undefined
  return createHash('sha256').update(JSON.stringify([id, path])).digest('hex')
}

/** 绝对路径（以 / 开头），且不含控制字符（Cc），长度有上限。 */
function isSafeAbsolutePath(value: string): boolean {
  if (value.length <= 1 || value.length > MAX_PATH) return false
  if (!value.startsWith('/')) return false
  if (/\p{Cc}/u.test(value)) return false
  return true
}

/** 名称含不可打印、换行、双向控制字符或过长时拒绝，不做截断或删改。 */
function cleanSubject(value: string): string {
  const text = value.trim()
  if (text === '' || text.length > MAX_SUBJECT) return ''
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) return ''
  return text
}
