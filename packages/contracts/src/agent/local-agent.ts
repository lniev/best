import { z } from 'zod';
import {
  codeGuideSchema,
  codeGuideSummarySchema,
  guideSettingsSchema,
} from './code-guide.js';
import { executionImageIdsSchema } from './execution-image.js';
import { partMessageSchema } from './message-part.js';
import { localSkillChoiceSchema, localSkillUseSchema } from './local-skills.js';
import { pluginHostActionSchema } from './plugin-host.js';
import { workbenchLayoutSchema } from './workbench.js';

const id = z.uuidv4().lowercase();
// The host resolves the native thread from its own journal. The renderer
// cannot provide a Codex home, native thread ID or lock path.
export const codexThreadQuerySchema = z.strictObject({ projectId: id, conversationId: id });
export type CodexThreadQuery = z.infer<typeof codexThreadQuerySchema>;
export const codexThreadStateSchema = z.enum(['available', 'busy', 'closing', 'unknown']);
export type CodexThreadState = z.infer<typeof codexThreadStateSchema>;
// These two refusals happen before a task is recorded. Errors from an
// already-started task must still be shown in its own transcript.
export const codexThreadBlockedMessages = {
  busy: '会话正在其他客户端使用，本轮未发送。',
  closing: '会话正在关闭，本轮未发送。',
} as const;

const relative = z.string().min(1).max(1024);
const agentId = z.enum([
  'codex',
  'claude',
  'acp',
  'best-local',
  'gemini',
  'qwen',
  'kimi',
  'kiro',
  'dsh',
]);
const modelId = z
  .string()
  .min(1)
  .max(160)
  // Claude Code includes the context suffix in the selectable model ID.
  .regex(/^[a-zA-Z0-9_./:@+-]+(?:\[1[mM]\])?$/);
export const localAgentChoiceSchema = z.strictObject({
  conversationId: id,
  agentId: agentId.exclude(['best-local']),
});
export type LocalAgentChoice = z.infer<typeof localAgentChoiceSchema>;
const defaultAgentId = z.union([agentId, z.literal('cloud')]);
// ACP provides its own level IDs. The dispatching host also checks the
// selected model's current list before forwarding an ID to the provider.
export const agentEffortSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,47}$/);
export type AgentEffort = z.infer<typeof agentEffortSchema>;
const permission = z.enum(['read-only', 'workspace-write', 'full-access']);
const count = z.int().nonnegative();
const subagentSchema = z.strictObject({
  key: z.string().min(1).max(64),
  // Time observed by the desktop journal, absent on older history.
  recordedAt: z.int().nonnegative().optional(),
  name: z.string().min(1).max(100).optional(),
  model: z.string().min(1).max(128).optional(),
  task: z.string().min(1).max(2000).optional(),
  result: z.string().min(1).max(6000).optional(),
  stage: z.enum(['spawn', 'send', 'wait', 'close', 'update']).optional(),
});
const activitySchema = z
  .strictObject({
    id: z.string().min(1).max(64),
    action: z.enum([
      'read',
      'search',
      'list',
      'command',
      'edit',
      'tool',
      'compact',
      'diff',
      'dispatch',
      'model-wait',
      'image-generation',
      'background',
      'summary',
    ]),
    state: z.enum(['pending', 'running', 'completed', 'failed', 'cancelled']),
    // Turn-local target identity for display only. Never a path or raw query.
    groupKey: z.string().regex(/^g[1-9]\d{0,8}$/).optional(),
    startedAt: z.int().nonnegative().optional(),
    finishedAt: z.int().nonnegative().optional(),
    imageCount: z.int().min(1).max(24).optional(),
    // Main process only: subagent metadata on progress/tool events.
    subagent: subagentSchema.optional(),
  })
  .refine(
    ({ action, groupKey }) => groupKey === undefined ||
      action === 'read' || action === 'edit' || action === 'search',
    { message: 'invalid activity group', path: ['groupKey'] },
  )
  .refine(
    ({ action, startedAt, finishedAt, imageCount }) =>
      (imageCount === undefined || action === 'image-generation') &&
      (action === 'image-generation' || action === 'summary'
        ? startedAt === undefined || finishedAt === undefined || startedAt <= finishedAt
        : startedAt === undefined && finishedAt === undefined),
    { message: 'invalid activity timing or image count' },
  )
  .refine(
    (activity) =>
      activity.subagent === undefined || activity.action === 'tool',
    { message: 'subagent metadata requires a tool activity', path: ['subagent'] },
  );
const taskEventSchema = z
  .strictObject({
    seq: z.int().positive(),
    kind: z.enum([
      'progress',
      'output',
      'answer',
      'error',
      'summary',
      'command',
      'file',
      'steer',
      'compact',
    ]),
    text: z.string().max(65536),
    // Main process only: identifies persisted images shown by this event.
    executionImageIds: executionImageIdsSchema.optional(),
    // Newly recovered events keep their original journal sequence. This
    // identifies the following user steer for display in an earlier reply.
    recoveredBefore: z.int().positive().optional(),
    // Optional for journals created before tool updates had per-turn IDs.
    activity: activitySchema.optional(),
  })
  .refine(
    (event) =>
      event.activity?.subagent === undefined ||
      (event.kind === 'progress' && event.activity.action === 'tool'),
    {
      message: 'subagent metadata requires a progress/tool event',
      path: ['activity', 'subagent'],
    },
  )
  .refine(event => event.activity?.action !== 'image-generation' || event.kind === 'progress')
  .refine(event => event.activity?.action !== 'background' || event.kind === 'progress')
  .refine(event => event.activity?.action !== 'summary' || (
    !event.executionImageIds && (event.kind === 'summary' ||
      (event.kind === 'progress' && event.activity.state === 'completed'))
  ))
  .refine(event => event.recoveredBefore === undefined || (
    event.kind === 'progress' && event.recoveredBefore < event.seq &&
    (event.activity?.action === 'image-generation' || !!event.executionImageIds)
  ));
export const AUTO_COMPACT_PERCENT = 90;
export const agentUsageSchema = z.strictObject({
  input: count,
  output: count,
  total: count,
  cached: count.optional(),
  reasoning: count.optional(),
  used: count.optional(),
  window: z.int().positive().optional(),
  estimated: z.boolean().optional(),
  scope: z.enum(['turn', 'session']).optional(),
  tokensPerSecond: z.number().positive().optional(),
});
export type AgentUsage = z.infer<typeof agentUsageSchema>;
// ACP can report a window without consumption. Keep the existing contract
// for cloud usage and the all-or-nothing group of consumption counters.
export const localAgentUsageSchema = agentUsageSchema
  .extend({ speedSource: z.enum(['decode', 'stream', 'api']).optional() })
  .partial({ input: true, output: true, total: true })
  .refine((value) => {
    if (value.speedSource && value.tokensPerSecond === undefined) return false;
    if (value.input !== undefined && value.output !== undefined && value.total !== undefined)
      return true;
    return (
      value.used !== undefined &&
      value.window !== undefined &&
      value.input === undefined &&
      value.output === undefined &&
      value.total === undefined &&
      value.cached === undefined &&
      value.reasoning === undefined &&
      value.tokensPerSecond === undefined
    );
  });
export type LocalAgentUsage = z.infer<typeof localAgentUsageSchema>;
// Live samples are transient and independent of the provider's token ledger.
export const liveOutputRateSchema = z.discriminatedUnion('phase', [
  z.strictObject({ phase: z.enum(['sampling', 'tool', 'approval', 'waiting']) }),
  z.strictObject({ phase: z.literal('generating'), tokensPerSecond: z.number().positive() }),
]);
export type LiveOutputRate = z.infer<typeof liveOutputRateSchema>;
const privateFile =
  /^(?:node_modules|dist|build|coverage|out|id_(?:rsa|ed25519|ecdsa|dsa)|credentials?(?:\..*)?|secrets?(?:\..*)?|.*\.(?:pem|key|pfx|p12|kdbx|jks|asar|env|mobileprovision))$/i;
export function allowedProjectComponent(value: string) {
  return (
    !!value &&
    value.trim() === value &&
    !value.startsWith('.') &&
    !privateFile.test(value)
  );
}
export const localAttachmentNameSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[^\\/:�\p{Cc}\p{Cf}\p{Cs}]+$/u)
  .refine(allowedProjectComponent)
  .refine(
    (value) =>
      !/^(?:passwords?|tokens?|api[_-]?keys?|auth)\.(?:env|json|txt|ya?ml)$/i.test(
        value,
      ),
  );
const name = localAttachmentNameSchema;
const excerpt = z.string().min(1).max(32768);
export const localContextSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), path: relative, folderId: id.optional() }),
  z.strictObject({ kind: z.literal('directory'), path: relative }),
  z.strictObject({
    kind: z.literal('selection'),
    path: relative,
    startLine: z.int().positive(),
    endLine: z.int().positive(),
    text: excerpt,
  }),
  z.strictObject({ kind: z.literal('text'), name, text: excerpt }),
  z.strictObject({
    kind: z.literal('image'),
    name,
    data: z.string().min(24).max(5592450),
  }),
]);
export type LocalContext = z.infer<typeof localContextSchema>;
const badge = z.strictObject({
  kind: z.enum(['file', 'directory', 'selection', 'text', 'image']),
  label: z.string().min(1).max(1152),
});
export type ContextBadge = z.infer<typeof badge>;
const settings = {
  effort: agentEffortSchema.optional(),
  fast: z.boolean().optional(),
  permission: permission.optional(),
  compact: z.boolean().optional(),
};
const localAgentInfo = z.strictObject({
  id: agentId,
  name: z.string(),
  available: z.boolean(),
  reason: z.string().optional(),
  models: z.array(
    z.strictObject({
      id: modelId,
      name: z.string(),
      efforts: z.array(agentEffortSchema).max(32).optional(),
      effortLabels: z.array(z.strictObject({
        value: agentEffortSchema,
        label: z.string().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]+$/u),
      })).max(32).optional(),
      defaultEffort: agentEffortSchema.optional(),
      supportsFast: z.boolean().optional(),
      fastTier: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/).optional(),
      isDefault: z.boolean().optional(),
      images: z.boolean().optional(),
    }),
  ),
  resume: z.boolean(),
  // Absent when Best cannot initiate compaction for this agent.
  autoCompact: z.boolean().optional(),
  enabled: z.boolean().optional(),
  defaultModelId: modelId.optional(),
  customPath: z.boolean().optional(),
  pathLabel: z.string().max(160).optional(),
  version: z.string().max(100).optional(),
  login: z.enum(['signed-in', 'signed-out', 'unknown']).optional(),
  checkedAt: z.int().nonnegative().optional(),
  diagnostic: z.string().max(512).optional(),
  canListModels: z.boolean().optional(),
  autoListModels: z.boolean().optional(),
  modelsLoaded: z.boolean().optional(),
  // An invalidated automatic catalog is being checked. Its previous choices
  // are not authorized for a new turn until the listing returns.
  modelsRefreshing: z.literal(true).optional(),
  modelRefreshAfter: z.int().nonnegative().optional(),
});
export type LocalAgentInfo = z.infer<typeof localAgentInfo>;
export type DesktopAgentId = z.infer<typeof defaultAgentId>;

export const localPluginGrantSchema = z.strictObject({
  installationId: z.uuid(),
  name: z.string().min(1).max(160),
  actions: z.array(pluginHostActionSchema).min(1).max(9),
});
export type LocalPluginGrant = z.infer<typeof localPluginGrantSchema>;

// Only display metadata leaves Main. A saved entry is not a filesystem grant.
export const localBranchSchema = z.strictObject({
  id,
  projectId: id,
  parentConversationId: id,
  throughTaskId: id,
  kind: z.enum(['branch', 'side']),
  title: z.string().min(1).max(160),
  createdAt: z.int().nonnegative(),
  agentId: agentId.exclude(['best-local']),
  ancestorTaskIds: z.array(id).max(31),
});
export type LocalBranch = z.infer<typeof localBranchSchema>;

export const localProjectSchema = z.strictObject({
  id,
  // id identifies the working directory. A workspace groups one or more
  // directories without making a directory grant transferable.
  workspaceId: id.optional(),
  workspaceName: z.string().min(1).optional(),
  position: z.int().nonnegative().optional(),
  folderPosition: z.int().nonnegative().optional(),
  projectless: z.literal(true).optional(),
  name: z.string().min(1),
  alias: z.string().min(1).max(60).optional(),
  favorite: z.boolean(),
  lastOpenedAt: z.int().nonnegative(),
  authorized: z.boolean(),
  kind: z.enum(['folder', 'worktree']),
  // Derived from registered worktrees. The main checkout may no longer be listed.
  isLinkedWorktree: z.boolean().optional(),
  parentProjectId: id.optional(),
  pluginGrants: z.array(localPluginGrantSchema).max(128).optional(),
  guideSettings: guideSettingsSchema.optional(),
});
export type LocalProject = z.infer<typeof localProjectSchema>;

export const localActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('search'), query: z.string().max(256) }),
  z.strictObject({ kind: z.literal('read'), path: relative }),
  z.strictObject({
    kind: z.literal('write'),
    path: relative,
    content: z.string().max(32768),
  }),
  z.strictObject({
    kind: z.literal('run'),
    script: z.enum(['test', 'build', 'typecheck', 'lint']),
  }),
]);
export type LocalAction = z.infer<typeof localActionSchema>;

// Claude keys answers by the original question text. Preserve that text and
// the original labels, even when the UI renders a localized recommendation.
const questionText = (max: number) => z.string().max(max).refine(value =>
  !!value.trim() && !/[\p{Bidi_Control}\0]/u.test(value),
);
const localQuestionSchema = z.strictObject({
  question: questionText(4000),
  header: z.string().max(120),
  options: z.array(z.strictObject({
    label: questionText(500),
    description: z.string().max(4000),
    preview: z.string().max(16000).optional(),
  })).min(2).max(4).refine(options =>
    new Set(options.map(option => option.label.trim())).size === options.length,
  ),
  multiSelect: z.boolean(),
});
export const localQuestionsSchema = z.array(localQuestionSchema).min(1).max(4).refine(questions =>
  new Set(questions.map(item => item.question.trim())).size === questions.length,
);
export type LocalQuestion = z.infer<typeof localQuestionSchema>;

// Only indexes and free text cross back to the host, never a replacement
// question, tool input or permission scope.
const optionIndex = z.int().min(0).max(3);
const answerText = z.string().trim().min(1).max(2000);
const localQuestionAnswerSchema = z.strictObject({
  selected: z.array(optionIndex).max(4).refine(ids => new Set(ids).size === ids.length),
  text: answerText.optional(),
  notes: z.array(z.strictObject({ index: optionIndex, text: answerText })).min(1).max(4).optional(),
}).refine(({ selected, text, notes = [] }) =>
  (selected.length > 0 || !!text) && notes.every(note => selected.includes(note.index)) &&
  new Set(notes.map(note => note.index)).size === notes.length,
);
export type LocalQuestionAnswer = z.infer<typeof localQuestionAnswerSchema>;
export const localQuestionAnswersSchema = z.array(localQuestionAnswerSchema).min(1).max(4);

export const localCommandSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('snapshot') }),
  z.strictObject({ op: z.literal('refreshKimiUsage'), taskId: id }),
  z.strictObject({ op: z.literal('rescan') }),
  z.strictObject({ op: z.literal('probe'), agentId }),
  z.strictObject({ op: z.literal('setAutoCompact'), agentId, enabled: z.boolean() }),
  localAgentChoiceSchema.extend({ op: z.literal('selectAgent') }),
  z.strictObject({ op: z.literal('agentPath'), agentId, reset: z.boolean() }),
  z.strictObject({
    op: z.literal('agentEnabled'),
    agentId,
    enabled: z.boolean(),
  }),
  z.strictObject({ op: z.literal('defaultAgent'), agentId: defaultAgentId }),
  z.strictObject({ op: z.literal('defaultModel'), agentId, modelId }),
  z.strictObject({ op: z.literal('pick'), agentId: agentId.optional() }),
  z.strictObject({ op: z.literal('newProjectless') }),
  z.strictObject({ op: z.literal('addProjectFolder'), projectId: id, folderId: id.optional() }),
  z.strictObject({ op: z.literal('setPrimaryFolder'), projectId: id }),
  z.strictObject({ op: z.literal('detachProjectFolder'), projectId: id }),
  z.strictObject({
    op: z.literal('renameWorkspace'),
    projectId: id,
    name: z.string().trim().max(60).regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u),
  }),
  z.strictObject({
    op: z.literal('reorderProjects'),
    workspaceIds: z.array(id).min(1).max(100).refine(ids => new Set(ids).size === ids.length),
  }),
  z.strictObject({ op: z.literal('moveConversation'), conversationId: id, projectId: id.nullable() }),
  z.strictObject({ op: z.literal('grant'), projectId: id }),
  z.strictObject({
    op: z.literal('select'),
    agentId: agentId.optional(),
    projectId: id,
    conversationId: id.optional(),
  }),
  z.strictObject({
    op: z.literal('favorite'),
    projectId: id,
    favorite: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('rename'),
    projectId: id,
    alias: z
      .string()
      .trim()
      .max(60)
      .regex(/^[^\p{Cc}\p{Cf}\p{Cs}]*$/u),
  }),
  z.strictObject({ op: z.literal('remove'), projectId: id }),
  z.strictObject({
    op: z.literal('removeConversation'),
    conversationId: id,
    includeDescendants: z.literal(true).optional(),
  }),
  z.strictObject({ op: z.literal('archiveConversation'), conversationId: id }),
  z.strictObject({ op: z.literal('restoreConversation'), conversationId: id }),
  z.strictObject({
    op: z.literal('forkConversation'),
    id,
    projectId: id,
    parentConversationId: id,
    throughTaskId: id,
    kind: z.enum(['branch', 'side']),
    agentId: agentId.exclude(['best-local']),
  }),
  z.strictObject({ op: z.literal('syncParent'), conversationId: id }),
  z.strictObject({
    op: z.literal('models'),
    agentId,
    forModel: modelId.optional(),
    projectId: id.optional(),
    automatic: z.literal(true).optional(),
  }),
  z.strictObject({ op: z.literal('revoke'), projectId: id }),
  z.strictObject({
    op: z.literal('clearPluginGrant'),
    projectId: id,
    installationId: z.uuid(),
    action: pluginHostActionSchema.optional(),
  }),
  z.strictObject({
    op: z.literal('start'),
    projectId: id,
    agentId,
    modelId,
    delayMinutes: z.int().min(1).max(1440).optional(),
    conversationId: id.optional(),
    terminalDraftId: id.optional(),
    taskId: id,
    prompt: z.string().trim().min(1).max(8000),
    ...settings,
    side: z.literal(true).optional(),
    promptSuggestion: z.literal(true).optional(),
    queue: z.boolean().optional(),
    context: z.array(localContextSchema).max(10).optional(),
    skill: localSkillChoiceSchema.optional(),
    skipAutoSkills: z.literal(true).optional(),
    guide: z.literal(true).optional(),
  }),
  z.strictObject({
    op: z.literal('steer'),
    taskId: id,
    requestId: id,
    prompt: z.string().trim().min(1).max(8000),
  }),
  z.strictObject({
    op: z.literal('cancel'), taskId: id,
    // Removing an unsent item must never stop a turn that has since started.
    expectedStatus: z.enum(['queued', 'scheduled']).optional(),
  }),
  z.strictObject({ op: z.literal('clearPermissions'), conversationId: id }),
  z.strictObject({ op: z.literal('forgetPermission'), id }),
  z.strictObject({
    op: z.literal('setProjectFullAccess'),
    projectId: id,
    agentId: agentId.exclude(['best-local']),
    enabled: z.boolean(),
  }),
  z.strictObject({
    op: z.literal('decide'),
    approvalId: id,
    choice: z.enum(['deny', 'once', 'session', 'project']),
    network: z.literal(true).optional(),
  }),
  z.strictObject({
    op: z.literal('answerQuestions'),
    approvalId: id,
    answers: localQuestionAnswersSchema.nullable(),
  }),
  z.strictObject({ op: z.literal('undo'), taskId: id, changeId: id }),
  z.strictObject({ op: z.literal('undoTurn'), taskId: id }),
]).refine(
  (command) =>
    command.op !== 'start' ||
    command.terminalDraftId === undefined ||
    command.conversationId === undefined,
  {
    message: 'terminalDraftId is only valid when no conversationId is present',
    path: ['terminalDraftId'],
  },
);
export type LocalCommand = z.infer<typeof localCommandSchema>;

export const localTaskSchema = z.strictObject({
  // Its artifacts must never be resolved relative to the new directory.
  relocated: z.literal(true).optional(),
  partsVersion: z.literal(1).optional(),
  // Agent-initiated work has an owner, but no new user message.
  backgroundOf: id.optional(),
  partMessages: z.array(partMessageSchema).max(256).optional(),
  id,
  conversationId: id,
  projectId: id,
  modelId,
  agentId,
  scheduledAt: z.int().positive().optional(),
  resumeIssue: z.string().max(256).optional(),
  prompt: z.string().max(8000),
  ...settings,
  context: z.array(badge).max(10).optional(),
  skillUses: z.array(localSkillUseSchema).max(4).optional(),
  usage: localAgentUsageSchema.optional(),
  liveOutputRate: liveOutputRateSchema.optional(),
  steerable: z.boolean().optional(),
  createdAt: z.int().nonnegative(),
  status: z.enum([
    'queued',
    'scheduled',
    'running',
    'waiting',
    'completed',
    'cancelled',
    'failed',
    'interrupted',
  ]),
  events: z.array(taskEventSchema),
  imageOutputs: z.array(relative).max(24).optional(),
  changeNotice: z.string().max(256).optional(),
  changes: z.array(
    z.strictObject({
      id,
      path: relative,
      diff: z.string(),
      undone: z.boolean(),
      canUndo: z.boolean().optional(),
    }),
  ),
  guide: z.literal(true).optional(),
  // Saved only in the local encrypted history; never sent to the renderer.
  codeGuides: z.array(codeGuideSchema).max(3).optional(),
  guideSummaries: z.array(codeGuideSummarySchema).max(3).optional(),
});
export type LocalTask = z.infer<typeof localTaskSchema>;

export const localSnapshotSchema = z.strictObject({
  userId: z.int().positive(),
  revision: z.int().nonnegative(),
  agents: z.array(localAgentInfo),
  defaultAgentId: defaultAgentId.optional(),
  layout: workbenchLayoutSchema.optional(),
  projects: z.array(localProjectSchema),
  activeProjectId: id.optional(),
  activeConversationId: id.optional(),
  agentChoices: z.array(localAgentChoiceSchema).max(1000).optional(),
  branches: z.array(localBranchSchema).max(1000).optional(),
  // Display metadata for archived roots and branches; messages stay out of snapshots.
  archivedConversations: z
    .array(
      z.strictObject({
        conversationId: id,
        projectId: id,
        parentConversationId: id.optional(),
        title: z.string().max(200),
        archivedAt: z.int().positive(),
        count: z.int().min(1).max(2000),
      }),
    )
    .max(2000)
    .optional(),
  tasks: z.array(localTaskSchema),
  permissionGrants: z.array(z.strictObject({
    projectId: id,
    conversationId: id,
    agentId,
    fullAccess: z.boolean(),
    tools: z.array(z.string()),
  })).optional(),
  projectPermissions: z
    .array(
      z.strictObject({
        id,
        projectId: id,
        agentId,
        label: z.string().min(1).max(256),
      }),
    )
    .max(256)
    .optional(),
  projectFullAccess: z
    .array(
      z.strictObject({
        projectId: id,
        agentId,
      }),
    )
    .max(1000)
    .optional(),
  approval: z
    .strictObject({
      id,
      taskId: id,
      expiresAt: z.int().nonnegative().optional(),
      title: z.string(),
      detail: z.string(),
      source: z.string(),
      remember: z.string().optional(),
      persist: z.string().optional(),
      allowNetwork: z.literal(true).optional(),
      questions: localQuestionsSchema.optional(),
    })
    .refine(view => !view.questions || (view.detail === '' && view.remember === undefined &&
      view.persist === undefined && view.allowNetwork === undefined))
    .optional(),
});
export type LocalSnapshot = z.infer<typeof localSnapshotSchema>;

export const localStreamCursorSchema = z.strictObject({
  userId: z.int().positive(),
  revision: z.int().nonnegative(),
});
export type LocalStreamCursor = z.infer<typeof localStreamCursorSchema>;
export const localStreamChangeSchema = z.union([
  z.strictObject({
    taskId: id,
    from: z.int().min(0).max(65536),
    event: taskEventSchema,
  }),
  z.strictObject({ taskId: id, usage: localAgentUsageSchema }),
  z.strictObject({ taskId: id, liveOutputRate: liveOutputRateSchema }),
]);
export type LocalStreamChange = z.infer<typeof localStreamChangeSchema>;
export const localStreamBatchSchema = z.strictObject({
  userId: z.int().positive(),
  baseRevision: z.int().nonnegative(),
  revision: z.int().nonnegative(),
  changes: z.array(localStreamChangeSchema).max(256),
});
export type LocalStreamBatch = z.infer<typeof localStreamBatchSchema>;
export type LocalStreamUpdate =
  { batch: LocalStreamBatch } | { snapshot: LocalSnapshot };
