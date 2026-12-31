import type { LocalAgentInfo, LocalCommand, LocalTask } from '@best/contracts'
import { inputSignature, prepareInput } from '../agent/context'
import { ensure } from '../agent/errors'
import { access, type Project } from '../projects/access'
import { supportsCompaction } from './context-usage'

export type Start = Extract<LocalCommand, { op: 'start' }>
type Prepared = ReturnType<typeof prepareInput>
type Pending = {
  project: Project
  input: Prepared
  size: number
  folders: Map<string, Project>
  skill?: Start['skill']
  skipAutoSkills?: true
  automaticSkillIds: string[]
}

export function checkedModel(
  input: Pick<Start, 'modelId' | 'effort' | 'fast' | 'compact'>,
  agent: LocalAgentInfo,
) {
  const { modelId, effort, fast, compact } = input
  const model = agent.models.find((item) => item.id === modelId)
  if (compact) ensure(!effort && fast === undefined, '压缩上下文不使用思考强度或 Fast')
  if (effort) {
    // Older Codex drafts allowed the common three levels before discovery.
    const supported =
      model?.efforts ?? (agent.id === 'codex' && modelId === 'default' ? ['low', 'medium', 'high'] : [])
    ensure(supported.includes(effort), '当前模型不支持该思考强度，请刷新模型或恢复默认')
  }
  if (fast !== undefined) ensure(model?.supportsFast, '当前模型不支持 Fast，请刷新模型或关闭 Fast')
  return model
}

export function validateOptions(input: Start, agent: LocalAgentInfo, nativeId?: string) {
  const { compact, context, queue, conversationId, delayMinutes } = input
  ensure(!compact || (!input.skill && !input.guide && !input.promptSuggestion), '压缩上下文不能同时指定技能、导读或提示建议')
  ensure(!(input.skill && input.skipAutoSkills), '不能同时指定技能并跳过自动技能')
  ensure(!queue || (conversationId && !delayMinutes), '只能在当前执行中的会话排队，不能同时预约')
  ensure(
    !compact || (conversationId && nativeId && !queue && !delayMinutes && !context?.length),
    '压缩需要可续接的空闲会话，请先移除附件',
  )
  ensure(!compact || supportsCompaction(agent), '当前 Agent 不支持手动压缩上下文')
  const model = checkedModel(input, agent)
  if (model?.images === false) ensure(!context?.some((item) => item.kind === 'image'), '当前模型不支持图片')
}

// The durable task only gets labels. Keep exact bytes and the active directory
// grant in memory through dispatch, including when waiting for an earlier turn.
export class TurnInputs {
  private readonly pending = new Map<LocalTask, Pending>()
  private readonly signatures = new WeakMap<LocalTask, string>()

  constructor(private readonly resolveFolder?: (projectId: string, folderId: string) => Project) {}

  admit(task: LocalTask, project: Project, input: Start, automaticSkillIds: string[] = []) {
    const folders = new Map<string, Project>()
    const prepared = prepareInput(project, input, folderId => {
      ensure(this.resolveFolder && task.projectId === input.projectId, '引用文件夹无效，请重新选择')
      const folder = this.resolveFolder(task.projectId, folderId)
      folders.set(folderId, folder)
      return folder
    })
    const size = prepared.images.reduce(
      (total, image) => total + Buffer.byteLength(image),
      Buffer.byteLength(prepared.text),
    )
    let total = size
    for (const entry of this.pending.values()) total += entry.size
    ensure(total <= 64 * 1024 * 1024, '等待执行的附件过多，请等待已有任务完成或减少附件')
    if (prepared.badges.length) task.context = prepared.badges
    const entry: Pending = { project, input: prepared, size, folders, automaticSkillIds: [...automaticSkillIds] }
    if (input.skill) entry.skill = { id: input.skill.id, revision: input.skill.revision }
    if (input.skipAutoSkills) entry.skipAutoSkills = true
    this.pending.set(task, entry)
    this.signatures.set(task, prepared.signature)
  }

  validateDuplicate(task: LocalTask, input: Start) {
    const signature = this.signatures.get(task)
    ensure(
      signature !== undefined
        ? signature === inputSignature(input)
        : !input.context?.length && !task.context?.length && !input.skill && !input.skipAutoSkills,
      '任务内容已变化，请重新核对',
    )
  }

  forTurn(task: LocalTask, project: Project) {
    const entry = this.pending.get(task)
    ensure(entry && project === entry.project, '原任务上下文或目录授权已失效，请重新发送')
    const turn: {
      text: string
      instructions?: string
      images: Prepared['images']
      skill?: Start['skill']
      skipAutoSkills?: true
      automaticSkillIds?: string[]
      checkFolders?: () => void
    } = { text: entry.input.text, images: entry.input.images }
    if (entry.folders.size) {
      // Check before preparing the turn and again immediately before sending
      // it. A fresh grant for the same folder cannot authorize queued bytes.
      turn.checkFolders = () => {
        const message = '引用文件夹已变更或授权失效，请重新选择文件'
        ensure(this.pending.get(task) === entry && this.resolveFolder, message)
        for (const [id, folder] of entry.folders) {
          ensure(this.resolveFolder(task.projectId, id) === folder, message)
          access(folder)
        }
      }
      turn.checkFolders()
    }
    if (entry.input.instructions) turn.instructions = entry.input.instructions
    if (entry.skill) turn.skill = { id: entry.skill.id, revision: entry.skill.revision }
    if (entry.skipAutoSkills) turn.skipAutoSkills = entry.skipAutoSkills
    if (entry.automaticSkillIds?.length) turn.automaticSkillIds = entry.automaticSkillIds
    return turn
  }

  // Detaching and re-adding a folder must not revive a queued attachment.
  invalidateFolder(folderId: string) {
    for (const [task, entry] of this.pending)
      if (entry.folders.size && (task.projectId === folderId || entry.folders.has(folderId)))
        this.pending.delete(task)
  }

  prune(tasks: Map<string, LocalTask>) {
    for (const task of this.pending.keys()) {
      if (tasks.get(task.id) !== task || !['queued', 'scheduled', 'running', 'waiting'].includes(task.status))
        this.pending.delete(task)
    }
  }
}
