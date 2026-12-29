import { z } from 'zod';
import { executionImageIdsSchema } from './execution-image.js';
import { looksSensitive } from './skill-files.js';

export const CHAT_ACTIVITY_LIMITS = { parts: 160, frames: 640 } as const;

const status = z.enum([
  'pending',
  'running',
  'completed',
  'failed',
  'denied',
  'cancelled',
]);
const fields = {
  status,
  durationMs: z.int().min(0).max(86400000).optional(),
  error: z.enum(['invalid', 'unavailable', 'timeout', 'execution']).optional(),
};

// Defence in depth for already approved public labels and excerpts. This is
// not a redactor. Never pass unreviewed model, process or tool data here.
function publicText(value: string) {
  return (
    !/[\p{Cs}\p{Cf}\u0000-\u0009\u000b-\u001f\u007f-\u009f]/u.test(value) &&
    !/(?:bearer\s+|(?:api[ _-]?key|token|cookie|password|secret|authorization)\s*[:=]|sk-[\w-]{8}|-----BEGIN |:\/\/|(?:^|\s)(?:\/|~\/|[a-z]:\\|\$\s)|<\/?(?:think|reasoning)\b)/i.test(
      value.normalize('NFKC'),
    )
  );
}

const label = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) =>
      /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(value) && publicText(value),
  );
const tool = {
  ...fields,
  name: label,
  inputCount: z.int().min(0).max(4096).optional(),
  resultBytes: z.int().min(0).max(16777216).optional(),
};

const safeActivityText = (text: string) => {
  const normalized = text.normalize('NFKC');
  return (
    !!normalized.trim() &&
    publicText(normalized) &&
    !looksSensitive(normalized) &&
    !/[\p{Zl}\p{Zp}<>]|(?:密码|密钥|令牌|验证码)[\s:=是为]*\S|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/iu.test(
      normalized,
    )
  );
};
export const subagentTaskTextSchema = z
  .string()
  .min(1)
  .max(500)
  .refine(safeActivityText);
export const subagentResultTextSchema = z
  .string()
  .min(1)
  .max(4000)
  .refine(safeActivityText);

// A read-only projection of LangChain's write_todos state, never its tool
// call, arguments, private reasoning, or dispatcher metadata.
export const TODO_ACTIVITY = '更新任务清单' as const;
export const chatTodoListSchema = z
  .array(
    z.strictObject({
      content: z.string().min(1).max(200).refine((text) => {
        const normalized = text.normalize('NFKC');
        return (
          !!normalized.trim() &&
          publicText(normalized) &&
          !looksSensitive(normalized) &&
          !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]|(?:密码|密钥|令牌|验证码)\s*[:=是]\s*\S|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}/iu.test(normalized)
        );
      }),
      status: z.enum(['pending', 'in_progress', 'completed']),
    }),
  )
  .max(24);
export type ChatTodoList = z.infer<typeof chatTodoListSchema>;

export const chatActivitySchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      ...fields,
      kind: z.literal('reasoning-summary'),
      summary: z
        .string()
        .max(2048)
        .refine((value) => !!value.trim() && publicText(value)),
    }),
    z.strictObject({
      ...tool,
      kind: z.literal('tool'),
      executionImageIds: executionImageIdsSchema.optional(),
    }),
    // Older clients ignore unknown kinds, but reject extra fields on 'tool'.
    z.strictObject({
      ...fields,
      kind: z.literal('todo-list'),
      name: z.literal(TODO_ACTIVITY),
      todos: chatTodoListSchema.optional(),
    }),
    z.strictObject({
      ...tool,
      kind: z.literal('mcp'),
      service: label,
      connection: z.enum(['remote', 'local']),
    }),
    z.strictObject({
      ...fields,
      kind: z.literal('terminal'),
      operation: z.enum(['check', 'build', 'test']),
      output: z.string().min(1).max(4096).refine(publicText).optional(),
      truncated: z.boolean().optional(),
      exitCode: z.int().min(0).max(255).optional(),
    }),
    z.strictObject({
      ...fields,
      kind: z.literal('subagent'),
      name: z.literal('子智能体'),
      agent: z.enum(['analyst', 'reviewer']),
      task: subagentTaskTextSchema.optional(),
      result: subagentResultTextSchema.optional(),
      resultBytes: z.int().min(0).max(16777216).optional(),
    }),
  ])
  .refine((data) => {
    if (isChatActivityActive(data) && data.durationMs !== undefined)
      return false;
    if (data.error !== undefined && data.status !== 'failed') return false;
    if (
      data.kind === 'tool' &&
      data.executionImageIds &&
      data.executionImageIds.length > 0 &&
      data.status !== 'completed'
    )
      return false;
    if (data.kind === 'tool' || data.kind === 'mcp') {
      return data.resultBytes === undefined || data.status === 'completed';
    }
    if (data.kind === 'subagent') {
      return (
        data.status === 'completed' ||
        (data.result === undefined && data.resultBytes === undefined)
      );
    }
    if (data.status === 'pending' || data.status === 'denied') return false;
    if (data.kind === 'todo-list')
      return (data.status === 'completed') === (data.todos !== undefined);
    if (data.kind === 'reasoning-summary') return true;
    if (data.truncated && !data.output) return false;
    if (data.status === 'completed') return data.exitCode === 0;
    return (
      data.exitCode === undefined ||
      (data.status === 'failed' && data.exitCode !== 0)
    );
  });

export const chatActivityPartSchema = z.strictObject({
  type: z.literal('data-activity'),
  id: z.uuidv4().refine((value) => value === value.toLowerCase()),
  data: chatActivitySchema,
});

export const chatActivityEntrySchema = z.strictObject({
  offset: z.int().nonnegative(),
  part: chatActivityPartSchema,
});

export type ChatActivity = z.infer<typeof chatActivitySchema>;
export type ChatActivityPart = z.infer<typeof chatActivityPartSchema>;
export type ChatActivityEntry = z.infer<typeof chatActivityEntrySchema>;

const kinds = new Set<string>(
  chatActivitySchema.options.map((option) => option.shape.kind.value),
);

export function isUnknownChatActivity(data: unknown) {
  return (
    !!data &&
    typeof data === 'object' &&
    'kind' in data &&
    typeof data.kind === 'string' &&
    !kinds.has(data.kind)
  );
}

export function isChatActivityActive(data: { status: z.infer<typeof status> }) {
  return data.status === 'pending' || data.status === 'running';
}

// Both endpoints apply this after parsing a complete snapshot, per part ID.
export function canUpdateChatActivity(
  previous: ChatActivity | undefined,
  next: ChatActivity,
) {
  if (!previous) return isChatActivityActive(next);
  if (!isChatActivityActive(previous) || next.status === 'pending')
    return false;
  if (previous.status === 'pending' && next.status === 'completed')
    return false;
  switch (previous.kind) {
    case 'todo-list':
      return next.kind === 'todo-list' && next.status !== 'running';
    case 'tool':
    case 'mcp':
      return (
        previous.kind === next.kind &&
        previous.name === next.name &&
        previous.inputCount === next.inputCount &&
        (previous.kind === 'tool' ||
          (next.kind === 'mcp' &&
            previous.connection === next.connection &&
            previous.service === next.service))
      );
    case 'reasoning-summary':
      return (
        next.kind === previous.kind && next.summary.startsWith(previous.summary)
      );
    case 'terminal':
      return (
        next.kind === previous.kind &&
        next.operation === previous.operation &&
        (next.output ?? '').startsWith(previous.output ?? '') &&
        (!previous.truncated ||
          (next.truncated === true && next.output === previous.output))
      );
    case 'subagent':
      return (
        next.kind === 'subagent' &&
        next.agent === previous.agent &&
        next.name === previous.name &&
        next.task === previous.task
      );
  }
}
