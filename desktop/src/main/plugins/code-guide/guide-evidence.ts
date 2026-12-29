import type { LocalTask } from '@best/contracts'
import { reviewable } from '../../filesystem/explorer'
import { snapshot, type Snapshot } from '../../filesystem/files'
import type { Access } from '../../projects/access'
import { previousVersion } from './versions'

const maxNames = 6
const maxBytes = 1024 * 1024

const namePattern = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\.[A-Za-z][A-Za-z0-9]+$/

/** 仅从用户原 prompt 提取明确的简单相对文件名；不扫描、不执行、不访问文件系统 */
export function mentionedNames(prompt: string): string[] {
  const found: string[] = []
  const add = (value: string) => {
    if (found.length >= maxNames) return
    const name = value.replace(/^\.\//, '')
    if (!namePattern.test(name)) return
    if (name.split('/').some((part) => part === '.' || part === '..' || part.startsWith('.'))) return
    if (name.includes('://') || name.startsWith('/')) return
    if (!reviewable(name)) return
    if (!found.includes(name)) found.push(name)
  }
  const quoted = /`([^`\s]+)`|(["'])([^"'\s]+)\2/g
  for (const match of prompt.matchAll(quoted)) {
    const value = match[1] ?? match[3]
    if (!value) continue
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith('/') || value.includes('\\')) continue
    add(value)
  }
  // 未包裹的简单相对路径：前面不能是 URL/路径字符，后面可紧跟中文（如“里”），排除 URL、绝对路径与 ..
  const bare = /(?:^|[^A-Za-z0-9_./:\\`"'-])((?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z][A-Za-z0-9]+)(?=$|[^A-Za-z0-9_./\\-]|\.(?![A-Za-z0-9]))/g
  for (const match of prompt.matchAll(bare)) {
    const value = match[1]
    const index = (match.index ?? 0) + match[0].lastIndexOf(value)
    const before = prompt.slice(Math.max(0, index - 2), index)
    if (before.endsWith('/') || before.endsWith('\\')) continue
    add(value)
  }
  return found.slice(0, maxNames)
}

/** 只读会话启动前的普通文件：跳过无效路径与访问前校验不通过的路径；缺失返回 null，读取失败返回 undefined */
function captureBefore(access: Access, path: string): Snapshot | null | undefined {
  if (!reviewable(path)) return undefined
  try {
    return snapshot(access, path, 'preview')
  } catch {
    return undefined
  }
}

function trustedSnapshots(access: Access, paths: readonly string[]): Map<string, Snapshot | null> {
  const result = new Map<string, Snapshot | null>()
  let total = 0
  for (const path of paths) {
    if (result.size >= maxNames) break
    try {
      const captured = captureBefore(access, path)
      if (captured === undefined) continue
      if (captured === null) {
        result.set(path, null)
        continue
      }
      const bytes = Buffer.byteLength(captured.text)
      if (total + bytes > maxBytes) continue
      total += bytes
      result.set(path, captured)
    } catch {
      // 单个文件失败不影响其它文件
    }
  }
  return result
}

/** 可信 seed 质量校验：undefined 表示没有证据；null 只在新增文件时可能成立 */
function trustedSeed(seed: Map<string, Snapshot | null> | undefined, path: string): Snapshot | null | undefined {
  if (!seed || !seed.has(path)) return undefined
  const value = seed.get(path)
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'object') return undefined
  if (typeof value.text !== 'string' || typeof value.version !== 'string' || value.version === '') return undefined
  if (typeof value.mode !== 'number') return undefined
  return { text: value.text, version: value.version, mode: value.mode }
}

function hasDevNullOld(diff: string, path: string): boolean {
  const lines = diff.split('\n')
  let index = lines.indexOf('--- /dev/null')
  if (index < 0 || lines[index + 1] !== '+++ b/' + path) return false
  index = lines.findIndex((line) => line.startsWith('@@'))
  return index >= 0
}

/**
 * 兼容 canUndo=false 的真实写入：仅凭用户原 prompt 明确提到的文件建立前置快照，
 * 并用本轮补丁双向应用验证 before/after，绝不修改任务、记录或撤销权限。
 */
export class GuideEvidence {
  private readonly before: Map<string, Snapshot | null>
  private readonly paths: readonly string[]
  private readonly grant: Access
  private readonly task: LocalTask

  constructor(grant: Access, task: LocalTask) {
    this.grant = grant
    this.task = task
    this.paths = mentionedNames(task.prompt)
    this.before = trustedSnapshots(grant, this.paths)
  }

  /**
   * 仅对当前 task.changes 中唯一、未撤销、canUndo=false、diff 非空的完全同路径记录验证；
   * 前置快照或可信 seed 必须存在；输出仅包含补丁双向应用成功且内容确实变化的路径。
   * 任何异常均跳过该路径，不中断任务；绝不修改 task/row/canUndo。
   */
  verified(seed?: Map<string, Snapshot | null>): Map<string, string> {
    const result = new Map<string, string>()
    const task = this.task
    for (const path of this.paths) {
      try {
        const rows = task.changes.filter((change) => change.path === path)
        if (rows.length !== 1) continue
        const row = rows[0]
        if (row.path !== path || row.undone || row.canUndo !== false || !row.diff || !reviewable(path)) continue
        const captured = this.before.has(path) ? this.before.get(path) : undefined
        const priorSnap = captured !== undefined ? captured : trustedSeed(seed, path)
        if (priorSnap === undefined) continue
        const added = hasDevNullOld(row.diff, path)
        if (added && priorSnap !== null) continue
        if (!added && priorSnap === null) continue
        // 新文件 before 明确为 null(/dev/null)，旧文件使用采集的前置快照或可信 seed
        const beforeText = priorSnap?.text ?? ''
        const after = snapshot(this.grant, path, 'preview')
        if (!after) continue
        if (after.text === beforeText) continue
        // 本轮补丁双向应用：previousVersion 重建的 turn 旧版必须与 before 逐字一致
        const prior = previousVersion([task], path, after.text)
        if (!prior || prior.source !== 'turn' || prior.text !== beforeText) continue
        result.set(path, after.version)
      } catch {
        // 单个路径失败不影响其它路径
      }
    }
    return result
  }
}
