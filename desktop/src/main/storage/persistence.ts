import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import {
  backendGrantSchema,
  backendManifestSchema,
  computerUseGrantSchema,
  guideReviewSchema,
  localAgentChoiceSchema,
  localPluginGrantSchema,
  localProjectSchema,
  localSnapshotSchema,
  localTaskSchema,
  type ExecutionImageVariant,
} from '@best/contracts'
import { AgentError, ensure, HistoryBusyError } from '../agent/errors'
import { savedAgentPermissionSchema } from '../permissions/project-grants'
import { mergeWorkspaces, workspaceNameSchema } from '../projects/organization'
import { validateBranches } from '../tasks/conversation-branches'
import { turnMemorySchema } from '../tasks/turn-memory'
import { migrateProjectOrganization } from './device-history'
import { imagePrefix, openExecutionImages } from './execution-images'
import { openPrivateProfile } from './private-profile'
import { openSqlite, sqliteBusy, transaction } from './sqlite'

const hash = z.string().regex(/^[a-f0-9]{64}$/)
const id = localTaskSchema.shape.id
const directoryId = z.string().regex(/^-?\d{1,20}:-?\d{1,20}:-?\d{1,20}$/)
const absolutePath = z
  .string()
  .max(4096)
  .refine((path) => isAbsolute(path) && resolve(path) === path && !path.includes('\0'))
const modelCatalog = z.strictObject({
  agentId: localTaskSchema.shape.agentId,
  program: hash,
  // Optional for existing profiles. An unstamped list cannot be trusted across accounts.
  inputStamp: hash.optional(),
  checkedAt: z.int().nonnegative(),
  models: localSnapshotSchema.shape.agents.element.shape.models,
})
export type StoredModelCatalog = z.infer<typeof modelCatalog>
const knowledgeRecord = z
  .strictObject({
    key: hash,
    updatedAt: z.int().nonnegative(),
    known: z.boolean().optional(),
    review: guideReviewSchema.omit({ step: true }).optional(),
  })
  .refine((value) => value.known !== undefined || value.review !== undefined)
export type StoredKnowledge = z.infer<typeof knowledgeRecord>
const project = localProjectSchema.omit({
  authorized: true,
  isLinkedWorktree: true,
  parentProjectId: true,
  pluginGrants: true,
  workspaceId: true,
  workspaceName: true,
  position: true,
  folderPosition: true,
}).extend({
  root: absolutePath,
  identity: directoryId,
  // Private to the encrypted record. The renderer only sees the validated live grant.
  rememberAccess: z.boolean().optional(),
  // Bound to a saved subscription and a specific Agent binary. The renderer
  // never receives these grants or a copy of the corresponding instructions.
  automationGrants: z.array(z.strictObject({ subscriptionId: id, digest: hash })).max(512).optional(),
  pluginGrants: z
    .array(
      localPluginGrantSchema.extend({
        revisionId: z.uuid(),
        version: z.int().positive(),
        packageDigest: hash,
      }),
    )
    .max(128)
    .optional(),
  // Older versions stored per-project results. Read and discard them on upgrade.
  modelCatalogs: z.array(modelCatalog).max(12).optional(),
  worktree: z
    .strictObject({
      common: absolutePath,
      commonIdentity: directoryId,
      adminIdentity: directoryId,
    })
    .optional(),
})
// Directory IDs remain the keys of grants and conversations. This ordered
// membership is device metadata, independent of those IDs and capabilities.
const workspace = z.strictObject({
  id,
  name: workspaceNameSchema.optional(),
  folderIds: z.array(id).min(1).max(100),
})
const handle = z.strictObject({
  conversationId: id,
  agentId: localTaskSchema.shape.agentId,
  nativeId: z
    .string()
    .min(1)
    .max(512)
    .refine((value) => !!value.trim() && !value.includes('\0')),
  program: hash,
  binary: hash.optional(),
  // Private Codex coordinates, never part of LocalTask or renderer snapshots.
  rolloutPath: z.string().min(1).max(4096).optional(),
  codexTurns: z.record(z.uuidv4(), z.uuid()).optional(),
})
const agentId = localTaskSchema.shape.agentId
const fullAccessSchema = z.strictObject({
  projectId: id,
  // Legacy records stored a conversation ID; treat a missing ID as merged per effective project and agent.
  // New records are always written without a conversation ID.
  conversationId: id.optional(),
  agentId,
  program: hash,
  directory: hash,
})
export type SavedFullAccess = z.infer<typeof fullAccessSchema>
export const programPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((path) => isAbsolute(path) && resolve(path) === path && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(path))
const preferences = z
  .strictObject({
    defaultAgentId: localSnapshotSchema.shape.defaultAgentId.unwrap(),
    disabled: z.array(agentId).max(agentId.options.length),
    autoCompact: z.partialRecord(agentId, z.boolean()).optional(),
    models: z.partialRecord(agentId, localTaskSchema.shape.modelId),
    paths: z.partialRecord(agentId, programPath),
  })
  .refine(
    (value) =>
      !value.paths['best-local'] &&
      (!value.models['best-local'] || z.uuid().safeParse(value.models['best-local']).success) &&
      new Set(value.disabled).size === value.disabled.length &&
      (value.defaultAgentId === 'cloud' || !value.disabled.includes(value.defaultAgentId)),
  )
export type AgentPreferences = z.infer<typeof preferences>
const backendRecord = z.strictObject({
  bundle: z.strictObject({
    manifest: backendManifestSchema,
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.int().positive().max(524288),
    files: z
      .array(z.strictObject({ path: z.string().max(512), text: z.string().max(262144) }))
      .min(2)
      .max(33),
  }),
  enabled: z.boolean(),
  grants: z.array(backendGrantSchema).max(100),
})

// Orca profile-state/documents/profile-state-domain-writes.ts keeps settings
// independent of history. Optional in the encrypted v1 index for existing profiles.
const stateSchema = z.strictObject({
  device: z.strictObject({ deviceId: id, deviceSecret: hash }),
  // A preview copied while the previous desktop still owned the source.
  // It cannot accept edits before the final, exclusively locked import.
  stagedDeviceCopy: z.literal(true).optional(),
  migratedProfiles: z.array(id).optional(),
  // A copy taken while a previous desktop version was still running may
  // receive additional turns before its first handover to this version.
  pendingImports: z.array(z.strictObject({
    profileId: id,
    projects: z.array(id).max(101),
    tasks: z.array(id).max(1000),
    branches: z.array(id).max(1000),
  })).optional(),
  agentPreferences: preferences.optional(),
  computerUseEnabled: z.boolean().optional(),
  computerUseCloudEnabled: z.boolean().optional(),
  computerUseGrants: z.array(computerUseGrantSchema).max(128).optional(),
  agentToolPermissions: z.array(savedAgentPermissionSchema).max(256).optional(),
  fullAccessPermissions: z.array(fullAccessSchema).max(1000).optional(),
  discoveredMcp: z.array(hash).max(256).optional(),
  skillPreferences: z.array(z.strictObject({ id: hash, enabled: z.boolean(), autoTrigger: z.boolean(), scope: hash })).max(512).optional(),
  modelCatalogs: z.array(modelCatalog).max(12).optional(),
  layout: localSnapshotSchema.shape.layout,
  activeProjectId: id.optional(),
  activeConversationId: id.optional(),
  projects: z.array(project).max(101),
  workspaces: z.array(workspace).max(100).optional(),
  tasks: z.array(localTaskSchema).max(1000),
  turnMemories: z.array(turnMemorySchema).max(1000).optional(),
  handles: z.array(handle).max(1000),
  agentChoices: z.array(localAgentChoiceSchema).max(1000).optional(),
  branches: localSnapshotSchema.shape.branches,
  // Optional for existing profiles. Archived roots/branches keep their rows; only the flag persists.
  archives: z.array(z.strictObject({ conversationId: id, archivedAt: z.int().positive() })).max(2000).optional(),
  backendPlugins: z.array(backendRecord).max(24).optional(),
  // At most 1000 tasks x 3 guides x 8 steps = 24000 records.
  knowledge: z.array(knowledgeRecord).max(24000).optional(),
})
const ref = z.tuple([hash, hash])
const indexSchema = stateSchema.extend({
  modelCatalogs: ref.optional(),
  knowledge: ref.optional(),
  projects: z.array(ref).max(101),
  tasks: z.array(ref).max(1000),
  turnMemories: ref.optional(),
  handles: z.array(ref).max(1000),
  branches: ref.optional(),
  backendPlugins: ref.optional(),
})
export type StoredProject = z.infer<typeof project>
export type StoredWorkspace = z.infer<typeof workspace>
export type StoredHandle = z.infer<typeof handle>
export type StoredState = z.infer<typeof stateSchema>
export type PreviewSnapshot = { taskId: string; index: number; html: string }
type AssetImport = { source: Persistence; tasks: StoredState['tasks'] }
type ImportScope = { source: Persistence; taskIds: Set<string> }
export type Persistence = {
  // Only the history worker consumes the authenticated, committed row hashes.
  taskDigest?(taskId: string): string | undefined
  load(): StoredState
  save(state: StoredState, previews?: PreviewSnapshot[], assets?: AssetImport): void
  // Strict reads distinguish an uncached asset from an unreadable stored one.
  readPreview?(taskId: string, index: number, strict?: boolean): string | undefined
  saveExecutionImage?(taskId: string, id: string, original: Uint8Array, thumbnail: Uint8Array): void
  readExecutionImage?(taskId: string, id: string, variant: ExecutionImageVariant, strict?: boolean): Uint8Array | undefined
  // Fire-and-forget checkpoint of the active task rows; the worker merges them
  // into its last committed state. Returns immediately.
  saveStreaming?(tasks: readonly StoredState['tasks'][number][], onFailure: () => void): void
  close(): void
  // Main-only: the private per-account scope directory (0700).
  readonly directory?: string
}

function validate(input: unknown) {
  const state = stateSchema.parse(input)
  for (const item of state.projects) delete item.modelCatalogs
  const projects = new Set(state.projects.map((p) => p.id))
  ensure(projects.size === state.projects.length)
  ensure(new Set(state.projects.map((p) => p.root)).size === projects.size)
  const folders = new Set(state.projects.filter(p => !p.projectless).map(p => p.id))
  ensure(folders.size <= 100 && projects.size - folders.size <= 1)
  for (const item of state.projects) {
    if (item.projectless) ensure(item.kind === 'folder' && !item.worktree && !item.rememberAccess &&
      !item.pluginGrants?.length && !item.automationGrants?.length)
  }
  if (state.workspaces) {
    const seen = new Set<string>()
    for (const group of state.workspaces) {
      ensure(!seen.has(group.id))
      seen.add(group.id)
      for (const folderId of group.folderIds) ensure(folders.delete(folderId))
    }
    ensure(folders.size === 0)
  }
  ensure(!state.activeProjectId || projects.has(state.activeProjectId))
  const conversations = new Map<string, StoredState['tasks'][number]>()
  const ids = new Set<string>()
  for (const task of state.tasks) {
    ensure(!ids.has(task.id) && projects.has(task.projectId))
    ids.add(task.id)
    ensure(task.events.length <= 2050 && task.events.every((event, i) => event.seq === i + 1))
    ensure(task.changes.every((change) => !change.canUndo))
    const prior = conversations.get(task.conversationId)
    if (task.backgroundOf) {
      const parent = state.tasks.find(t => t.id === task.backgroundOf)
      ensure(parent && parent !== task && ids.has(parent.id) && parent.status === 'completed' &&
        !parent.compact && parent.projectId === task.projectId && parent.conversationId === task.conversationId &&
        parent.agentId === task.agentId && task.agentId === 'kimi')
    }
    // A conversation stays on its project, and local/native tasks do not mix.
    // Native handles are independent per agent; the selected model belongs to
    // each individual turn, including queued requests.
    ensure(
      !prior ||
        (prior.projectId === task.projectId &&
          (prior.agentId === 'best-local') === (task.agentId === 'best-local')),
    )
    conversations.set(task.conversationId, task)
  }
  if (state.turnMemories) {
    const byId = new Map(state.tasks.map(task => [task.id, task]))
    for (const item of state.turnMemories) {
      const source = byId.get(item.taskId)
      ensure(source?.status === 'completed' && !source.compact && source.agentId !== 'best-local' &&
        source.projectId === item.projectId && source.conversationId === item.conversationId)
      byId.delete(item.taskId)
    }
  }
  const branches = state.branches ?? []
  validateBranches(state.tasks, branches)
  const branchById = new Map(branches.map((b) => [b.id, b]))
  for (const branch of branches) ensure(projects.has(branch.projectId))
  const branchTask = (conversationId: string) => {
    const branch = branchById.get(conversationId)
    const task = conversations.get(conversationId)
    ensure(!branch || !task || task.projectId === branch.projectId)
    return branch
  }
  if (state.activeConversationId) {
    const task = conversations.get(state.activeConversationId)
    const branch = branchTask(state.activeConversationId)
    // A freshly created branch/side may not have sent its first message yet.
    ensure(task || branch)
    const projectId = task?.projectId ?? branch?.projectId
    ensure(!state.activeProjectId || projectId === state.activeProjectId)
  }
  const combos = new Set(state.tasks.filter(t => !t.relocated).map(t => t.conversationId + '/' + t.agentId))
  const bound = new Set<string>()
  for (const item of state.handles) {
    const combo = item.conversationId + '/' + item.agentId
    ensure(!bound.has(combo) && combos.has(combo))
    if (item.codexTurns || item.rolloutPath) {
      ensure(item.agentId === 'codex')
      const turns = new Set<string>()
      for (const [taskId, turnId] of Object.entries(item.codexTurns ?? {})) {
        ensure(!turns.has(turnId) && state.tasks.some(t => t.id === taskId && !t.relocated &&
          t.conversationId === item.conversationId && t.agentId === 'codex'))
        turns.add(turnId)
      }
    }
    bound.add(combo)
  }
  const chosen = new Set<string>()
  for (const { conversationId } of state.agentChoices ?? []) {
    const owner = conversations.get(conversationId)
    const branch = branchTask(conversationId)
    ensure(
      (owner && owner.agentId !== 'best-local') ||
        (!owner && branch),
    )
    ensure(!chosen.has(conversationId))
    chosen.add(conversationId)
  }
  const archived = new Set<string>()
  for (const { conversationId } of state.archives ?? []) {
    // Archived IDs must be a root with tasks or a branch (branchTask checks the
    // project match and allows a fresh branch that has no task yet).
    const branch = branchTask(conversationId)
    ensure(conversations.has(conversationId) || !!branch)
    ensure(!archived.has(conversationId))
    archived.add(conversationId)
  }
  const pluginIds = new Set<string>()
  for (const plugin of state.backendPlugins ?? []) {
    const pluginId = plugin.bundle.manifest.id
    ensure(!pluginIds.has(pluginId))
    pluginIds.add(pluginId)
    const tools = new Set(plugin.bundle.manifest.tools.map((tool) => tool.name))
    const granted = new Set<string>()
    for (const grant of plugin.grants) {
      ensure(projects.has(grant.projectId) && !granted.has(grant.projectId))
      granted.add(grant.projectId)
      for (const name of grant.tools) ensure(tools.has(name))
    }
    ensure(plugin.enabled || plugin.grants.length === 0)
  }
  const grantIds = new Set<string>()
  const grantScopes = new Set<string>()
  for (const grant of state.computerUseGrants ?? []) {
    // Cloud input cannot be remembered globally; it requires a per-source consent.
    ensure(!(grant.source === 'cloud' && grant.kind === 'input'))
    const scope = [grant.source, grant.kind, grant.subjectId].join('\0')
    ensure(!grantIds.has(grant.id) && !grantScopes.has(scope))
    grantIds.add(grant.id)
    grantScopes.add(scope)
  }
  const toolPermissionIds = new Set<string>()
  for (const granted of state.agentToolPermissions ?? []) {
    ensure(!toolPermissionIds.has(granted.id))
    toolPermissionIds.add(granted.id)
  }
  const fullAccessScopes = new Set<string>()
  for (const granted of state.fullAccessPermissions ?? []) {
    // Legacy scopes dedupe by project, conversation (null when absent) and agent; one project may span sessions.
    const scope = JSON.stringify([granted.projectId, granted.conversationId ?? null, granted.agentId])
    ensure(!fullAccessScopes.has(scope))
    fullAccessScopes.add(scope)
  }
  const knowledgeKeys = new Set<string>()
  for (const item of state.knowledge ?? []) {
    ensure(!knowledgeKeys.has(item.key))
    knowledgeKeys.add(item.key)
  }
  return state
}

const maxRow = 48 * 1024 * 1024
const maxTotal = 256 * 1024 * 1024
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const unavailable = (error?: unknown) => error instanceof HistoryBusyError || sqliteBusy(error)
  ? new HistoryBusyError()
  : new AgentError('本机历史存储不可用，请检查目录权限、版本与其他运行实例')

const previewKey = (taskId: string, index: number) => 'pv:' + digest(taskId + '/' + index)
const previewBytes = 1024 * 1024
function collectPreviews(state: StoredState) {
  const keys = new Map<string, { taskId: string; index: number }>()
  for (const task of state.tasks) {
    if (task.status !== 'completed' || task.partsVersion !== 1) continue
    for (const message of task.partMessages ?? []) {
      for (const part of message.parts) {
        if (part.type === 'visualization' && part.artifactId === task.id + ':html:' + part.index)
          keys.set(previewKey(task.id, part.index), { taskId: task.id, index: part.index })
      }
    }
  }
  return keys
}

function collectImageRefs(state: StoredState, previous?: ReadonlyMap<string, string>) {
  const refs = new Map<string, string>()
  for (const task of state.tasks)
    for (const event of task.events)
      for (const imageId of event.executionImageIds ?? []) {
        const key = task.id + '/' + imageId
        refs.set(key, previous?.get(key) ?? imagePrefix(task.id, imageId))
      }
  return refs
}

function importImages(
  images: ReturnType<typeof openExecutionImages>,
  refs: ReadonlyMap<string, string>,
  { source, taskIds }: ImportScope,
  previous?: ReadonlyMap<string, string>,
  staged?: ReadonlyMap<string, unknown>,
) {
  const insert = images.beginBatch()
  for (const key of refs.keys()) {
    if (previous?.has(key) || staged?.has(key)) continue
    const [taskId, imageId] = key.split('/')
    if (!taskIds.has(taskId)) continue
    ensure(source.readExecutionImage)
    const original = source.readExecutionImage(taskId, imageId, 'original', true)
    const thumbnail = source.readExecutionImage(taskId, imageId, 'thumbnail', true)
    if (!original && !thumbnail) continue
    ensure(original && thumbnail)
    insert(taskId, imageId, original, thumbnail)
  }
}

export function recordCipher(profile: ReturnType<typeof openPrivateProfile>) {
  const { key, owner } = profile
  const aad = (row: string) => Buffer.from(owner + '/1/' + row)
  function seal(row: string, json: string) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aad(row))
    return Buffer.concat([iv, cipher.update(json, 'utf8'), cipher.final(), cipher.getAuthTag()])
  }

  function unseal(row: string, data: Uint8Array) {
    const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
    cipher.setAAD(aad(row))
    cipher.setAuthTag(data.subarray(-16))
    return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8')
  }

  return { seal, unseal }
}

function records(db: DatabaseSync, profile: ReturnType<typeof openPrivateProfile>) {
  const { seal, unseal } = recordCipher(profile)
  // Preview bodies never enter a task snapshot, stream checkpoint or renderer
  // IPC. Adopt them in the same commit as the task and delete with the task.
  function updatePreviews(
    before: ReturnType<typeof collectPreviews>,
    after: ReturnType<typeof collectPreviews>,
    previews: PreviewSnapshot[],
    importing?: ImportScope,
  ) {
    const remove = db.prepare('DELETE FROM records WHERE id=?')
    for (const row of before.keys()) if (!after.has(row)) remove.run(row)
    if (!previews.length && !importing) return
    const insert = db.prepare('INSERT INTO records(id,body) VALUES(?,?) ON CONFLICT(id) DO NOTHING')
    let used = Number(db.prepare("SELECT coalesce(sum(length(body)),0) AS size FROM records WHERE id GLOB 'pv:*'").get()?.size)
    if (importing) {
      // Ordinary preview generation is best-effort. Migration must commit
      // every existing snapshot or roll back the entire profile merge.
      const { source, taskIds } = importing
      for (const [row, { taskId, index }] of after) {
        if (before.has(row) || !taskIds.has(taskId)) continue
        ensure(source.readPreview)
        const html = source.readPreview(taskId, index, true)
        if (html === undefined) continue
        ensure(html && Buffer.byteLength(html) <= previewBytes)
        const sealed = seal(row, html)
        ensure(used + sealed.length <= maxTotal && insert.run(row, sealed).changes === 1)
        used += sealed.length
      }
    }
    for (const { taskId, index, html } of previews) {
      const row = previewKey(taskId, index)
      if (!after.has(row) || before.has(row) || !html || Buffer.byteLength(html) > previewBytes) continue
      const sealed = seal(row, html)
      if (used + sealed.length > maxTotal) continue
      if (insert.run(row, sealed).changes) used += sealed.length
    }
  }

  function preview(row: string) {
    const stored = db.prepare('SELECT CASE WHEN length(body) BETWEEN 29 AND ? THEN body END AS body FROM records WHERE id=?')
      .get(previewBytes + 28, row)
    if (!stored) return undefined
    ensure(stored.body instanceof Uint8Array)
    return unseal(row, stored.body)
  }

  // The authenticated index covers order and membership as well as per-row
  // digests. Dropping a task or substituting an older row must never look valid.
  function read() {
    const totals = db
      .prepare("SELECT count(*) AS count, sum(length(body)) AS size FROM records WHERE id NOT GLOB 'im:*' AND id NOT GLOB 'pv:*'")
      .get()
    // Row budget: index (1) + models (1) + branches (1) + backend plugins (1)
    // + knowledge (1) + turn memories (1) + folders (100 + projectless) + tasks (1000) + handles (1000).
    ensure(totals && Number(totals.count) <= 2107 && Number(totals.size) <= maxTotal)
    const select = db.prepare('SELECT body FROM records WHERE id=? AND length(body) BETWEEN 29 AND ?')
    const hashes = new Map<string, string>()
    function get(row: string, expected?: string) {
      const data = select.get(row, row === 'index' ? 512 * 1024 : maxRow)?.body
      ensure(data instanceof Uint8Array && !hashes.has(row))
      const text = unseal(row, data)
      const sum = digest(text)
      ensure(!expected || expected === sum)
      hashes.set(row, sum)
      return JSON.parse(text) as unknown
    }
    const { projects, tasks, handles, modelCatalogs, branches, backendPlugins, knowledge, turnMemories, ...info } =
      indexSchema.parse(get('index'))
    const load = ([row, sum]: [string, string]) => get(row, sum)
    const state = validate({
      ...info,
      ...(modelCatalogs && { modelCatalogs: load(modelCatalogs) }),
      ...(branches && { branches: load(branches) }),
      ...(backendPlugins && { backendPlugins: load(backendPlugins) }),
      ...(knowledge && { knowledge: load(knowledge) }),
      ...(turnMemories && { turnMemories: load(turnMemories) }),
      projects: projects.map(load),
      tasks: tasks.map(load),
      handles: handles.map(load),
    })
    ensure(hashes.size === totals.count)
    return { hashes, state }
  }

  function write(state: StoredState, previous: Map<string, string>) {
    const put = db.prepare(
      'INSERT INTO records(id,body) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
    )
    const hashes = new Map<string, string>()
    let total = 0
    function save(row: string, value: unknown) {
      const json = JSON.stringify(value)
      const size = Buffer.byteLength(json) + 28
      total += size
      ensure(size <= (row === 'index' ? 512 * 1024 : maxRow) && total <= maxTotal)
      const sum = digest(json)
      if (previous.get(row) !== sum) put.run(row, seal(row, json))
      hashes.set(row, sum)
      return [row, sum]
    }
    const { projects, tasks, handles, modelCatalogs, branches, backendPlugins, knowledge, turnMemories, ...info } = state
    save('index', {
      ...info,
      ...(modelCatalogs?.length && { modelCatalogs: save(digest('model-catalogs'), modelCatalogs) }),
      ...(branches?.length && { branches: save(digest('branches'), branches) }),
      ...(backendPlugins?.length && { backendPlugins: save(digest('backend-plugins'), backendPlugins) }),
      ...(knowledge?.length && { knowledge: save(digest('knowledge'), knowledge) }),
      ...(turnMemories?.length && { turnMemories: save(digest('turn-memories'), turnMemories) }),
      projects: projects.map((p) => save(digest('project/' + p.id), p)),
      tasks: tasks.map((t) => save(digest('task/' + t.id), t)),
      handles: handles.map((h) => save(digest('handle/' + h.conversationId + '/' + h.agentId), h)),
    })
    const remove = db.prepare('DELETE FROM records WHERE id=?')
    for (const row of previous.keys()) if (!hashes.has(row)) ensure(remove.run(row).changes === 1)
    return hashes
  }
  return { read, write, updatePreviews, preview }
}

export function openPersistence(root: string, api: string, userId: number, beforeWrite?: () => void): Persistence {
  let files: ReturnType<typeof openPrivateProfile>
  try {
    files = openPrivateProfile(root, api, userId, beforeWrite)
  } catch (error) {
    throw unavailable(error)
  }
  return initialize(files, { beforePrune: beforeWrite })
}

// An offline upgrade may also operate on a staged device copy. Preserve the
// handover flag: only opening the live source can finalize that copy.
export function upgradeProjectIndex(files: ReturnType<typeof openPrivateProfile>) {
  ensure(!files.fresh)
  const db = openSqlite(files)
  try {
    return transaction(db, files, 'open', () => {
      const rows = records(db, files)
      const { state, hashes } = rows.read()
      const next = migrateProjectOrganization(state)
      if (next === state) return false
      rows.write(validate(next), hashes)
      return true
    })
  } finally {
    db.close()
  }
}

export function openProfilePersistence(
  files: ReturnType<typeof openPrivateProfile>,
  readOnly = false,
  seed?: Persistence,
  finishStaging?: () => Persistence,
): Persistence {
  return initialize(files, { readOnly, seed, finishStaging })
}

function initialize(
  files: ReturnType<typeof openPrivateProfile>,
  options: {
    readOnly?: boolean
    seed?: Persistence
    finishStaging?: () => Persistence
    beforePrune?: () => void
  },
): Persistence {
  const { readOnly = false, seed, finishStaging, beforePrune } = options
  let connection: DatabaseSync | undefined
  let closed = false
  function close() {
    if (closed) return
    closed = true
    try {
      connection?.close()
    } finally {
      files.release()
    }
  }
  try {
    ensure(!readOnly || !files.fresh)
    ensure(!seed || files.fresh)
    const db = openSqlite(files, readOnly)
    connection = db
    const rows = records(db, files)
    const initial = transaction(db, files, readOnly ? 'read' : 'open', () => {
      const images = openExecutionImages(db, files)
      const previous = files.fresh ? undefined : rows.read()
      if (previous && (readOnly || !previous.state.stagedDeviceCopy)) return { ...previous, images }
      const source = previous ? finishStaging?.() : seed
      ensure(!previous || source)
      // Install the device identity and re-encrypt its assets in the same
      // transaction as the schema. Never commit a temporary empty history.
      const state: StoredState = source ? validate(source.load()) : {
        device: { deviceId: randomUUID(), deviceSecret: randomBytes(32).toString('hex') },
        projects: [],
        tasks: [],
        handles: [],
      }
      if (previous) {
        // A staged copy has no independent writes. Include edits, additions,
        // removals and late assets from the original in this one transaction.
        ensure(!state.stagedDeviceCopy && state.device.deviceId === previous.state.device.deviceId &&
          state.device.deviceSecret === previous.state.device.deviceSecret)
        if (previous.state.workspaces && !state.workspaces) {
          const keep = new Set(state.projects.map(item => item.id))
          const groups = previous.state.workspaces
            .map(group => ({ ...group, folderIds: group.folderIds.filter(id => keep.has(id)) }))
            .filter(group => group.folderIds.length)
          state.workspaces = mergeWorkspaces(state.projects, groups, undefined, new Map())
        }
        db.exec("DELETE FROM records WHERE id GLOB 'pv:*' OR id GLOB 'im:*'")
      }
      if (source) {
        const scope = { source, taskIds: new Set(state.tasks.map(task => task.id)) }
        rows.updatePreviews(new Map(), collectPreviews(state), [], scope)
        importImages(images, collectImageRefs(state), scope)
      }
      return { hashes: rows.write(state, previous?.hashes ?? new Map()), state, images }
    })
    const { images } = initial
    let imageRefs = collectImageRefs(initial.state)
    let previewRefs = collectPreviews(initial.state)
    // Images saved before their event is persisted; the next save adopts or drops them.
    const staged = new Map<string, { taskId: string; prefix: string }>()
    if (!readOnly && !files.fresh) {
      beforePrune?.()
      transaction(db, files, 'write', () => images.prune(new Set(imageRefs.values())))
    }
    const { deviceId, deviceSecret } = initial.state.device
    const writable = !readOnly && !initial.state.stagedDeviceCopy
    let taskCount = initial.state.tasks.length
    let hashes = initial.hashes
    let opened: StoredState | undefined = initial.state
    return {
      directory: dirname(files.path),
      taskDigest: taskId => hashes.get(digest('task/' + taskId)),
      load() {
        try {
          ensure(!closed)
          // The opening transaction already authenticated every history row.
          if (opened) {
            files.check()
            const state = opened
            opened = undefined
            return state
          }
          return transaction(db, files, 'read', rows.read).state
        } catch (error) {
          throw unavailable(error)
        }
      },
      save(input, previews = [], assets) {
        try {
          ensure(!closed && writable && !input.stagedDeviceCopy)
          const state = validate(input)
          ensure(state.device.deviceId === deviceId && state.device.deviceSecret === deviceSecret)
          let importing: ImportScope | undefined
          if (assets) {
            // A renderer window may contain only part of the stored history.
            // Check the complete committed set, including hidden conversations.
            const merged = new Set(state.tasks.map(task => task.id))
            let retained = 0
            for (const id of merged) if (hashes.has(digest('task/' + id))) retained++
            ensure(retained === taskCount && assets.tasks.every(task => merged.has(task.id)))
            importing = { source: assets.source, taskIds: new Set(assets.tasks.map(task => task.id)) }
          }
          const next = collectImageRefs(state, imageRefs)
          const nextPreviews = collectPreviews(state)
          let stagedNext: typeof staged | undefined
          if (staged.size) {
            const statuses = new Map(state.tasks.map((task) => [task.id, task.status]))
            stagedNext = new Map(staged)
            for (const [key, entry] of staged) {
              const status = statuses.get(entry.taskId)
              if (next.has(key) || (status !== 'running' && status !== 'waiting')) stagedNext.delete(key)
            }
          }
          hashes = transaction(db, files, 'write', () => {
            rows.updatePreviews(previewRefs, nextPreviews, previews, importing)
            for (const [ref, prefix] of imageRefs) if (!next.has(ref)) images.drop(prefix)
            if (stagedNext)
              for (const [key, entry] of staged)
                if (!stagedNext.has(key) && !next.has(key)) images.drop(entry.prefix)
            if (importing) importImages(images, next, importing, imageRefs, staged)
            return rows.write(state, hashes)
          })
          taskCount = state.tasks.length
          imageRefs = next
          previewRefs = nextPreviews
          if (stagedNext) {
            staged.clear()
            for (const [key, entry] of stagedNext) staged.set(key, entry)
          }
          opened = undefined
        } catch (error) {
          throw unavailable(error)
        }
      },
      readPreview(taskId, index, strict = false) {
        try {
          ensure(!closed)
          const row = previewKey(taskId, index)
          if (!previewRefs.has(row)) return undefined
          return transaction(db, files, 'read', () => rows.preview(row))
        } catch (error) {
          if (strict) throw unavailable(error)
          return undefined
        }
      },
      saveExecutionImage(taskId, id, original, thumbnail) {
        try {
          ensure(!closed && writable)
          ensure(hashes.has(digest('task/' + taskId)))
          images.save(taskId, id, original, thumbnail)
          staged.set(taskId + '/' + id, { taskId, prefix: imagePrefix(taskId, id) })
        } catch (error) {
          if (error instanceof AgentError) throw error
          throw unavailable()
        }
      },
      readExecutionImage(taskId, id, variant, strict = false) {
        try {
          ensure(!closed)
          if (!imageRefs.has(taskId + '/' + id)) return undefined
          return transaction(db, files, 'read', () => images.read(taskId, id, variant))
        } catch (error) {
          if (strict) throw unavailable(error)
          return undefined
        }
      },
      close,
    }
  } catch (error) {
    close()
    throw unavailable(error)
  }
}
