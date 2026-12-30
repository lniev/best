import { createHash, randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { isAbsolute, relative } from 'node:path'
import type { AgentApproval, AgentTurn } from '@best/agent-core'
import type { LocalTask } from '@best/contracts'
import { ensure } from '../agent/errors'
import type { HostAdapter } from '../agent/registry'
import { reviewable } from '../filesystem/explorer'
import { imageRequest } from '../filesystem/task-images'
import { target } from '../filesystem/files'
import { directory, type Access } from '../projects/access'
import { sameProgram } from '../tasks/agent-settings'
import type { ApprovalQueue } from './approval'
import { savedAgentPermissionSchema, type SavedAgentPermission } from './project-grants'

export { savedAgentPermissionSchema, type SavedAgentPermission }

type Storage = { initial: SavedAgentPermission[]; save: (next: SavedAgentPermission[]) => void }

type Grant = {
  project: Access
  adapter: HostAdapter
  projectId: string
  conversationId: string
  mode: NonNullable<LocalTask['permission']>
  fullAccess: boolean
  tools: Map<string, string>
}

const MAX_SAVED = 256

// The page/request lifetime is host-only. It must never enter a grant or a journal.
type HostApproval = AgentApproval & { signal?: AbortSignal }

export function browserImportApproval(target: string, signal: AbortSignal): HostApproval {
  return { kind: 'network', tool: 'browser.import', target, signal }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function grantKey(conversationId: string, agentId: string) {
  return JSON.stringify([conversationId, agentId])
}

function savedKey(row: Pick<SavedAgentPermission, 'projectId' | 'agentId' | 'directory' | 'program' | 'scope'>) {
  return JSON.stringify([row.projectId, row.agentId, row.directory, row.program, row.scope])
}

// executable is an opaque command-line description, never parsed as a path.
// Both executable and fingerprint are required so a program change cannot
// inherit a previous installation's grant.
export function permissionProgram(adapter: HostAdapter): string | undefined {
  if (adapter.info.available !== true || !adapter.executable || !adapter.fingerprint) return
  return digest([adapter.info.id, adapter.executable, adapter.fingerprint])
}

// Read the directory identity through the live project capability and combine
// it with the root. On any failure no trusted directory is available and the
// caller must not persist or backfill saved permissions.
export function permissionDirectory(project: Access): string | undefined {
  try {
    project.current()
    return digest([project.root, directory(project.root)])
  } catch {
    return
  }
}

// Never classify shell text as a safe read. A structured, single project
// path and an active grant are required even when a provider says "read".
function ordinaryRead(project: Access, value?: string) {
  if (!value || value.split('/').includes('..')) return false
  const path = isAbsolute(value) ? relative(project.root, value) : value.replace(/^\.\//, '')
  if (!reviewable(path)) return false
  try {
    const stat = lstatSync(target(project, path).absolute)
    return stat.isDirectory() || (stat.isFile() && stat.nlink === 1)
  } catch {
    return false
  }
}

function scopeOf(scope?: AgentApproval) {
  if (!scope || !scope.tool || scope.tool.length > 128 || /[\p{Cc}\p{Cf}]/u.test(scope.tool)) return
  const { kind, tool, target } = scope
  if (kind === 'tool' || kind === 'read' || tool === 'ACP' || ((kind === 'model' || kind === 'network') && !target))
    return
  const description =
    kind === 'command'
      ? '执行命令'
      : kind === 'edit'
        ? '修改文件'
        : kind === 'model'
          ? '向同一接收方和模型发送消息及工具结果'
          : '访问同一网络目标'
  const label = (kind === 'model' ? description : tool + ' · ' + description).slice(0, 256)
  const notice =
    kind === 'model'
      ? '本会话允许后，可直接向上方接收方和模型发送后续消息及工具结果。'
      : kind === 'command'
        ? '本会话允许后，' + tool + ' 可以执行后续命令，包括内容不同的命令。'
        : '本会话允许后，' + tool + ' 可以继续' + description + '。'
  return { key: JSON.stringify([kind, tool, target]), label, notice }
}

// Session grants and the provider approval token are never persisted. Only a
// project-scoped tool grant, identified by stable digests, can be saved.
export class SessionPermissions {
  private readonly grants = new Map<string, Grant>()
  private entries: SavedAgentPermission[] = []

  constructor(
    private readonly queue: ApprovalQueue,
    private readonly storage?: Storage,
  ) {
    if (!storage || !Array.isArray(storage.initial)) return
    for (const input of storage.initial) {
      if (this.entries.length >= MAX_SAVED) break
      const parsed = savedAgentPermissionSchema.safeParse(input)
      if (parsed.success) this.entries.push(parsed.data)
    }
  }

  // Synchronously replace memory first; on throw restore the previous list and
  // report failure so the approval is rejected rather than left half-applied.
  private persist(next: SavedAgentPermission[]) {
    const previous = this.entries
    this.entries = next
    try {
      ensure(this.storage)
      this.storage.save(this.saved())
    } catch (error) {
      this.entries = previous
      throw error
    }
  }

  saved(): SavedAgentPermission[] {
    return structuredClone(this.entries)
  }

  projectSnapshot(): { id: string; projectId: string; agentId: LocalTask['agentId']; label: string }[] {
    return this.entries.map(({ id, projectId, agentId, label }) => ({ id, projectId, agentId, label }))
  }

  forget(id: string) {
    if (!this.storage) return
    const next = this.entries.filter((row) => row.id !== id)
    if (next.length !== this.entries.length) this.persist(next)
  }

  snapshot() {
    return [...this.grants.values()].flatMap((grant) => {
      const tools = [...grant.tools.values()]
      return grant.fullAccess || grant.tools.size
        ? [
            {
              conversationId: grant.conversationId,
              projectId: grant.projectId,
              agentId: grant.adapter.info.id,
              fullAccess: grant.fullAccess,
              tools,
            },
          ]
        : []
    })
  }

  clear(conversationId: string) {
    for (const [key, grant] of this.grants) if (grant.conversationId === conversationId) this.grants.delete(key)
  }

  revoke(projectId: string) {
    for (const [key, grant] of this.grants) if (grant.projectId === projectId) this.grants.delete(key)
    if (!this.storage) return
    const next = this.entries.filter((row) => row.projectId !== projectId)
    if (next.length !== this.entries.length) this.persist(next)
  }

  reconcile(available: (id: LocalTask['agentId']) => HostAdapter | undefined) {
    for (const [key, grant] of this.grants) {
      const current = available(grant.adapter.info.id)
      if (!current || !sameProgram(grant.adapter, current)) this.grants.delete(key)
    }
    if (!this.storage) return
    const next = this.entries.filter((row) => {
      const current = available(row.agentId)
      return !!current && permissionProgram(current) === row.program
    })
    if (next.length !== this.entries.length) this.persist(next)
  }

  turn(task: LocalTask, project: Access, adapter: HostAdapter, signal: AbortSignal, active: () => void) {
    const { conversationId, projectId } = task
    const key = grantKey(conversationId, adapter.info.id)
    const mode = task.permission ?? 'workspace-write'
    const prior = this.grants.get(key)
    const grant: Grant =
      prior &&
      prior.mode === mode &&
      prior.project === project &&
      prior.projectId === projectId &&
      sameProgram(prior.adapter, adapter)
        ? prior
        : {
            project,
            projectId,
            conversationId,
            adapter,
            mode,
            fullAccess: mode === 'full-access',
            tools: new Map(),
          }
    this.grants.set(key, grant)
    const current = (live: AbortSignal) => {
      active()
      ensure(!live.aborted && this.grants.get(key) === grant)
    }
    const requests = new Map<string, { signature: string; result: Promise<boolean> }>()
    const ask: AgentTurn['approve'] = async (title, detail, request?: HostApproval) => {
      current(signal)
      ensure(detail.length <= 560000 && title.length < 512, '确认内容过长')
      // A generated image is delivered in the chat. This only handles direct
      // launch requests the provider actually sends; it is not a shell sandbox.
      if (
        request?.kind === 'command' &&
        imageRequest(task) &&
        !/打开|访达|finder|预览窗口|\b(?:open|reveal)\b/i.test(task.prompt) &&
        /(?:^|[;&|\n])\s*(?:\/usr\/bin\/)?(?:open(?:\s|$)|osascript[^\n]*\bFinder\b)/i.test(detail)
      )
        return false
      const singleUse = request?.tool === 'browser.import'
      if (singleUse && (request.kind !== 'network' || !request.target || request.signal?.aborted)) return false
      const model = request?.kind === 'model'
      if (request?.kind === 'read' && ordinaryRead(project, request.target)) return true
      // Read-only, compact and full-access sessions keep their existing rules
      // even when a persisted project permission would otherwise match.
      if (!model && (mode === 'read-only' || task.compact)) return false
      // Importing another application's login state always needs a new decision,
      // even in full access mode or if the provider repeats a request ID.
      if (!model && !singleUse && grant.fullAccess) return true
      const scoped = singleUse ? undefined : scopeOf(request)
      const id = singleUse ? undefined : request?.id
      const live = singleUse && request.signal ? AbortSignal.any([signal, request.signal]) : signal
      const signature =
        id &&
        createHash('sha256')
          .update(JSON.stringify([title, detail, request]))
          .digest('hex')
      if (id) {
        const cached = requests.get(id)
        if (cached) return cached.signature === signature && cached.result
      }
      const program =
        this.storage && mode === 'workspace-write' && !task.compact && scoped && /^[\w.-]{1,100}$/.test(request?.tool ?? '') && task.agentId === adapter.info.id
          ? permissionProgram(adapter)
          : undefined
      const directoryKey = program ? permissionDirectory(project) : undefined
      const candidate =
        scoped && program && directoryKey
          ? { projectId, agentId: adapter.info.id, directory: directoryKey, program, scope: digest([mode, scoped.key]), label: scoped.label }
          : undefined
      const allowed = () =>
        (!!scoped && grant.tools.has(scoped.key)) ||
        (!!candidate &&
          this.entries.some((row) => savedKey(row) === savedKey(candidate)) &&
          permissionProgram(adapter) === candidate.program &&
          permissionDirectory(project) === candidate.directory)
      if (allowed()) return true
      const prompt = {
        title,
        detail,
        source: adapter.info.name + ' · ' + project.name + ' · ' + task.prompt.trim().replace(/\s+/g, ' ').slice(0, 48),
        remember: scoped?.notice,
        persist:
          candidate && this.entries.length < MAX_SAVED
            ? '本项目始终允许后，当前 Agent 在其他会话和重启后也可' +
              (request?.kind === 'command' ? '执行不同内容的命令' : '继续使用此权限') +
              '。'
            : undefined,
      }
      const result = this.queue.ask(
        task,
        prompt,
        live,
        allowed,
        (choice, network) => {
          current(live)
          if (network) return false
          if (choice === 'session' && scoped) {
            grant.tools.set(scoped.key, scoped.label)
            return true
          }
          if (choice === 'project') {
            if (!candidate || !this.storage) return false
            if (permissionProgram(adapter) !== candidate.program || permissionDirectory(project) !== candidate.directory)
              return false
            if (this.entries.some((row) => savedKey(row) === savedKey(candidate))) return true
            if (this.entries.length >= MAX_SAVED) return false
            this.persist([...this.entries, { id: randomUUID(), ...candidate }])
            return true
          }
          return choice === 'once'
        },
      )
      if (id && signature && requests.size < 1024) requests.set(id, { signature, result })
      return result
    }

    return { approve: ask }
  }
}
