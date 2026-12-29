import { z } from 'zod';
import {
  pluginHostActionSchema,
  pluginHostCallSchema,
  pluginHostResultSchema,
  type PluginHostCall,
  type PluginHostResult,
} from './plugin-host.js';
import {
  PLUGIN_SDK_LIMITS,
  PLUGIN_SQUARES_TARGET,
  pluginSdkErrorSchema,
  pluginSdkIdSchema as id,
  pluginServiceCallSchema,
  pluginTaskCancelResultSchema,
  pluginTaskLookupSchema,
  pluginTaskResultPageSchema,
  pluginTaskSnapshotSchema,
  pluginTaskTargetSchema,
  type PluginSdkErrorCode,
  type PluginServiceCall,
  type PluginTaskCancelResult,
  type PluginTaskLookup,
  type PluginTaskResultPage,
  type PluginTaskSnapshot,
} from './plugin-task.js';

// For string-only links inside the renderer. Validate direction
// and schema after decoding. Re-encoding also catches duplicate/escaped keys
// and numbers rounded into otherwise acceptable integers by JSON.parse.
export function decodePluginSdkFrame(text: unknown): unknown {
  if (typeof text !== 'string' || text.length > PLUGIN_SDK_LIMITS.frameLength)
    return null;
  try {
    const value: unknown = JSON.parse(text);
    return value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      JSON.stringify(value) === text
      ? value
      : null;
  } catch {
    return null;
  }
}

// Structured clone also accepts Maps, Dates, sparse arrays and cycles.
// Reject those before Zod can mistake an exotic value for empty params.
function isFrame(value: unknown) {
  let remaining = 1024;
  // Only direct payload strings for host.call may exceed 128. Look up
  // own data descriptors so an accessor is never run during validation.
  function fieldOf(object: unknown, key: string): unknown {
    if (object && typeof object === 'object')
      return Object.getOwnPropertyDescriptor(object, key)?.value;
  }
  const input =
    fieldOf(value, 'method') === 'host.call' ? fieldOf(value, 'params') : null;
  const output = fieldOf(value, 'ok') === true ? fieldOf(value, 'data') : null;
  function visit(item: unknown, depth: number, limit = 128): boolean {
    if (--remaining < 0 || depth > 6) return false;
    if (typeof item === 'string') return item.length <= limit;
    if (typeof item === 'number')
      return Number.isSafeInteger(item) && !Object.is(item, -0);
    if (!item || typeof item !== 'object')
      return item === null || typeof item === 'boolean';
    const array = Array.isArray(item);
    if (
      array
        ? item.length > 256
        : Object.getPrototypeOf(item) !== Object.prototype
    )
      return false;
    const keys = Reflect.ownKeys(item);
    if (array ? keys.length !== item.length + 1 : keys.length > 8) return false;
    return keys.every((key, index) => {
      if (array && key === 'length') return true;
      if (
        typeof key !== 'string' ||
        key.length > 32 ||
        (array && key !== String(index))
      )
        return false;
      const field = Object.getOwnPropertyDescriptor(item, key);
      const max =
        depth === 1 &&
        item === input &&
        ['url', 'command', 'path', 'content'].includes(key)
          ? 12000
          : depth === 1 &&
              item === output &&
              key === 'text' &&
              fieldOf(output, 'action')
            ? 20000
            : 128;
      return (
        !!field?.enumerable &&
        'value' in field &&
        visit(field.value, depth + 1, max)
      );
    });
  }
  return (
    visit(value, 0) &&
    JSON.stringify(value).length <= PLUGIN_SDK_LIMITS.frameLength
  );
}

function frame<S extends z.ZodType>(schema: S) {
  return z.preprocess((value) => (isFrame(value) ? value : null), schema);
}

const view = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const pair = z.literal('pair');
const target = pluginTaskTargetSchema;
export const pluginSdkCapabilitySchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('host.call'),
    target: pluginHostActionSchema,
  }),
  z.strictObject({ action: z.literal('views.open'), target: view }),
  z.strictObject({ action: z.literal('files.selectRead'), target: pair }),
  z.strictObject({
    action: z.enum([
      'services.call',
      'tasks.observe',
      'tasks.cancel',
      'tasks.readResult',
    ]),
    target,
  }),
]);
export type PluginSdkCapability = z.infer<typeof pluginSdkCapabilitySchema>;
export const pluginSdkContextSchema = z
  .strictObject({
    locale: z
      .string()
      .max(35)
      .regex(/^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/),
    theme: z.enum(['light', 'dark']),
    platform: z.enum(['web', 'desktop']),
    viewId: view,
    capabilities: z
      .array(pluginSdkCapabilitySchema)
      .max(256)
      .refine(
        (items) =>
          new Set(items.map((p) => p.action + ':' + p.target)).size ===
          items.length,
      ),
    taskId: id.optional(),
  })
  .refine(
    ({ viewId, capabilities }) =>
      !capabilities.some(
        (p) => p.action === 'views.open' && p.target === viewId,
      ),
  );
export type PluginSdkContext = z.infer<typeof pluginSdkContextSchema>;

// The challenge is for the bound, private endpoint. The host must check and
// consume it once against the actual instance, origin and current session.
const challenge = z.strictObject({
  challenge: z.string().regex(/^[0-9a-f]{32}$/),
});
export const pluginSdkChallengeSchema = frame(challenge);
export type PluginSdkChallenge = z.infer<typeof pluginSdkChallengeSchema>;
export const pluginSdkConnectOptionsSchema = z.strictObject({
  sdkMajor: z.literal(1),
});

const empty = z.strictObject({});
const task = z.strictObject({ taskId: id });
const lookup = z.strictObject({ target, requestId: id });
const subscribe = task.extend({ after: z.int().nonnegative() });
const read = task.extend({
  cursor: id.optional(),
  limit: z.int().positive().max(PLUGIN_SDK_LIMITS.pageSize).optional(),
});

function request<M extends string, P extends z.ZodType>(method: M, params: P) {
  return z.strictObject({ requestId: id, method: z.literal(method), params });
}

export const pluginSdkRequestSchema = frame(
  z.discriminatedUnion('method', [
    request('connect', challenge.extend(pluginSdkConnectOptionsSchema.shape)),
    request('context.get', empty),
    request('host.call', pluginHostCallSchema),
    request('views.open', z.strictObject({ target: view })),
    request('files.selectRead', z.strictObject({ target: pair })),
    request('services.call', pluginServiceCallSchema),
    request('tasks.lookup', lookup).refine(
      (r) => r.requestId !== r.params.requestId,
    ),
    request('tasks.get', task),
    request('tasks.subscribe', subscribe),
    request('tasks.cancel', task),
    request('tasks.readResult', read),
    request('tasks.unsubscribe', z.strictObject({ subscriptionId: id })).refine(
      (r) => r.requestId !== r.params.subscriptionId,
    ),
    request('disconnect', empty),
  ]),
);
export type PluginSdkRequest = z.infer<typeof pluginSdkRequestSchema>;

export const pluginSdkEventSchema = frame(
  z.strictObject({
    event: z.literal('task.updated'),
    subscriptionId: id,
    data: pluginTaskSnapshotSchema,
  }),
);
export type PluginSdkEvent = z.infer<typeof pluginSdkEventSchema>;

export function parsePluginSdkEvent(
  subscription: Extract<PluginSdkRequest, { method: 'tasks.subscribe' }>,
  value: unknown,
): PluginSdkEvent | null {
  const event = pluginSdkEventSchema.safeParse(value);
  if (!event.success || subscription.requestId !== event.data.subscriptionId)
    return null;
  const { taskId, after } = subscription.params;
  return event.data.data.taskId === taskId && event.data.data.seq > after
    ? event.data
    : null;
}

export const pluginSdkResponseSchema = frame(
  z.discriminatedUnion('ok', [
    z.strictObject({
      requestId: id,
      ok: z.literal(true),
      data: z.union([
        z.null(),
        z.boolean(),
        pluginHostResultSchema,
        pluginSdkContextSchema,
        pluginTaskSnapshotSchema,
        pluginTaskLookupSchema,
        pluginTaskResultPageSchema,
      ]),
    }),
    z.strictObject({
      requestId: id,
      ok: z.literal(false),
      error: pluginSdkErrorSchema,
    }),
  ]),
);
export type PluginSdkResponse = z.infer<typeof pluginSdkResponseSchema>;

// Bind the shape of a success to the validated pending request. Never infer
// its method from untrusted response fields or accept an unsolicited reply.
export function parsePluginSdkResponse(
  request: PluginSdkRequest,
  value: unknown,
): PluginSdkResponse | null {
  const parsed = pluginSdkResponseSchema.safeParse(value);
  if (!parsed.success || parsed.data.requestId !== request.requestId)
    return null;
  const reply = parsed.data;
  if (!reply.ok) return reply;
  const { data } = reply;
  switch (request.method) {
    case 'connect':
    case 'tasks.subscribe':
    case 'tasks.unsubscribe':
    case 'disconnect':
      return data === null ? reply : null;
    case 'context.get':
      return data && typeof data === 'object' && 'viewId' in data
        ? reply
        : null;
    case 'views.open':
      return typeof data === 'boolean' ? reply : null;
    case 'host.call':
      return data &&
        typeof data === 'object' &&
        'action' in data &&
        data.action === request.params.action
        ? reply
        : null;
    case 'files.selectRead':
      return null;
    case 'services.call':
      return request.params.target === PLUGIN_SQUARES_TARGET &&
        data &&
        typeof data === 'object' &&
        'state' in data
        ? reply
        : null;
    case 'tasks.lookup':
      return request.params.target === PLUGIN_SQUARES_TARGET &&
        data &&
        typeof data === 'object' &&
        'status' in data
        ? reply
        : null;
    case 'tasks.cancel':
    case 'tasks.get':
      return data &&
        typeof data === 'object' &&
        'state' in data &&
        data.taskId === request.params.taskId &&
        (request.method === 'tasks.get' ||
          pluginTaskCancelResultSchema.safeParse(data).success)
        ? reply
        : null;
    case 'tasks.readResult': {
      const { cursor, limit = PLUGIN_SDK_LIMITS.defaultPageSize } =
        request.params;
      if (!data || typeof data !== 'object' || !('items' in data)) return null;
      if (data.items.length > limit || (cursor && cursor === data.nextCursor))
        return null;
      const first = data.items[0];
      if (first && (cursor ? first.index === 1 : first.index !== 1))
        return null;
      return reply;
    }
  }
}

export type PluginSdkConnect = (
  options: z.infer<typeof pluginSdkConnectOptionsSchema>,
) => Promise<PluginSdkClient>;

export interface PluginSdkClient {
  host: { call(input: PluginHostCall): Promise<PluginHostResult> };
  context: { get(): Promise<PluginSdkContext> };
  views: { open(params: { target: string }): Promise<boolean> };
  files: {
    selectRead(params: { target: 'pair' }): Promise<{ ref: string; count: 2 }>;
  };
  services: {
    call(
      params: PluginServiceCall & { requestId: string },
    ): Promise<PluginTaskSnapshot>;
  };
  tasks: {
    lookup(params: z.infer<typeof lookup>): Promise<PluginTaskLookup>;
    get(params: z.infer<typeof task>): Promise<PluginTaskSnapshot>;
    subscribe(
      params: z.infer<typeof subscribe>,
      fn: (snapshot: PluginTaskSnapshot) => void,
    ): () => void;
    cancel(params: z.infer<typeof task>): Promise<PluginTaskCancelResult>;
    readResult(params: z.infer<typeof read>): Promise<PluginTaskResultPage>;
  };
  disconnect(): void;
  errors: {
    is(error: unknown, code: PluginSdkErrorCode): boolean;
    message(error: unknown): string;
  };
}
