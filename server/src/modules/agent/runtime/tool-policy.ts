import { isDeepStrictEqual } from 'node:util';
import { ToolMessage, type ToolCall } from '@langchain/core/messages';
import { tool } from 'langchain';
import type { JSONValue } from 'ai';
import { z } from 'zod';
import type { ModelTool } from '../model/model.service.js';
import {
  COMPUTER_USE_TIMEOUT_MS,
  toolDeadline,
  type Waiting,
} from './tool-deadline.js';
import { waitForOperation } from './wait-for-operation.js';
import {
  TurnBudget,
  MAX_RESULT_BYTES,
  MAX_INPUT_BYTES,
  MAX_FILE_INPUT_BYTES,
} from './turn-budget.js';
import { ToolResultPages } from './tool-result.js';
import type {
  ActivitySource,
  StartActivity,
  ToolActivity,
} from './tool-activity.js';
import type { TurnFiles } from '../files/turn-files.js';
import type { ComputerTurn } from '../computer-use/turn.js';
import { WRITE_TODOS, type FrameworkTodos } from './framework-todos.js';

// Tools must return model-visible, persistable JSON. Reject known private
// fields and tagged objects the checkpoint codec would revive before writing
// a node's output. Validate the raw JSON before pagination so truncation
// cannot leak it. Accepted calls' arguments and results are otherwise kept as-is.
const privateField =
  /^(?:authorization|cookie|setcookie|apikey|password|secret|clientsecret|token|accesstoken|refreshtoken|privatekey|reasoning|reasoningcontent|rawerror|stacktrace)$/i;
const jsonValue = z.json();

function canPersist(value: z.infer<typeof jsonValue>): boolean {
  if (typeof value === 'string') return !/^Bearer\s+\S+/i.test(value.trim());
  if (!value || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every(canPersist);
  if ((value.lc === 1 || value.lc === 2) && typeof value.type === 'string')
    return false;
  return Object.entries(value).every(
    ([key, item]) =>
      !privateField.test(key.replace(/[-_]/g, '')) && canPersist(item),
  );
}

const json = jsonValue.refine(canPersist);

export type AgentIdentity = {
  userId: number;
  conversationId: string;
  assistantId: string;
};

export type AgentTool = ModelTool & {
  enabled: boolean;
  readOnly: boolean;
  fileOperation?: 'read' | 'create';
  parallelKey?: string;
  authorize(identity: Readonly<AgentIdentity>): boolean;
  // Pre-registered session tools need a fresh capability after activation.
  available?(): boolean;
  reportsActivity?: true;
  mcpApproval?: true;
  transientResult?: true;
  record?: (
    call: Readonly<ValidatedCall>,
    result: string,
    signal: AbortSignal,
    activity?: ToolActivity,
  ) => Promise<void>;
  execute(
    input: Record<string, unknown>,
    identity: Readonly<AgentIdentity>,
    signal: AbortSignal,
    chargePrivate: (text: string) => void,
    start?: StartActivity,
    waiting?: Waiting,
    modelCallId?: string,
  ): Promise<JSONValue>;
};

const FILE_TOOLS = new Set([
  'list_chat_files',
  'read_chat_file',
  'search_chat_files',
  'create_chat_file',
]);
export const REDACTED_TOOL_RESULT = '{"redacted":true}';
const SUBAGENT_TASK = 'task';
const SUBAGENT_TASK_TIMEOUT_MS = 120_000;
export const isDeviceTool = (name: string) =>
  name === 'computer_use' || name === 'browser_use' || name === 'project_files';

export function isFileTool(name: string): boolean {
  return FILE_TOOLS.has(name);
}

type ValidatedCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
};

export class ToolError extends Error {
  constructor(
    readonly reason:
      | 'skill-limit'
      | 'skill-unavailable'
      | 'step-limit'
      | 'tool-denied'
      | 'tool-invalid'
      | 'tool-duplicate'
      | 'tool-limit'
      | 'tool-timeout'
      | 'tool-failed'
      | 'context-limit',
  ) {
    super(reason);
  }
}

// Scoped to one assistant attempt. The model only receives declarations.
export class ToolPolicy {
  readonly declarations: ModelTool[] = [];
  private readonly allowed = new Map<string, AgentTool>();
  private readonly calls: ValidatedCall[] = [];
  private readonly scheduled = new Set<string>();
  private readonly resumedIds = new Set<string>();
  private readonly fileTools = new Set<AgentTool>();
  private readonly computer?: AgentTool;
  private readonly subagents?: AgentTool;
  private batchStart = 0;
  private readonly pages = new ToolResultPages();
  private recordTail: Promise<void> = Promise.resolve();

  constructor(
    tools: readonly AgentTool[],
    private readonly identity: Readonly<AgentIdentity>,
    readonly budget = new TurnBudget(),
    files?: TurnFiles,
    computer?: ComputerTurn,
    private readonly todos?: FrameworkTodos,
    subagents?: AgentTool,
  ) {
    for (const tool of tools) {
      // Device tools are reserved for the current turn's verified channel.
      if (
        isDeviceTool(tool.name) ||
        tool.name === WRITE_TODOS ||
        tool.name === SUBAGENT_TASK
      )
        throw new ToolError('tool-denied');
      // Untrusted tools can never stand in for or register as file tools.
      if (isFileTool(tool.name) || tool.fileOperation !== undefined) continue;
      if (!this.authorized(tool)) continue;
      this.register(tool);
    }
    // Workspace results use a per-turn memory map, never the page cache.
    if (this.allowed.size > 0) this.register(this.pages.reader);
    for (const tool of files?.tools ?? []) {
      this.fileTools.add(tool);
      // An untrusted workspace must not inject even its directory into the prompt.
      if (!this.validFileTool(tool) || !this.authorized(tool))
        throw new ToolError('tool-denied');
      this.register(tool);
    }
    if (computer !== undefined) {
      const tool = computer.tool;
      if (!tool || !isDeviceTool(tool.name)) throw new ToolError('tool-denied');
      this.computer = tool;
      if (!this.authorizedComputer(tool)) throw new ToolError('tool-denied');
      this.register(tool);
    }
    if (subagents !== undefined) {
      if (!this.authorizedSubagents(subagents))
        throw new ToolError('tool-denied');
      this.subagents = subagents;
      this.register(subagents);
    }
    if (todos) this.declarations.push(todos.declaration);
  }

  private authorizedComputer(tool: AgentTool): boolean {
    if (tool === null || tool === undefined) return false;
    if (tool !== this.computer || typeof tool !== 'object') return false;
    return (
      isDeviceTool(tool.name) &&
      tool.readOnly === (tool.name === 'project_files') &&
      typeof tool.authorize === 'function' &&
      typeof tool.available === 'function' &&
      typeof tool.execute === 'function' &&
      tool.reportsActivity === true &&
      tool.transientResult === true &&
      tool.fileOperation === undefined &&
      tool.mcpApproval === undefined &&
      tool.parallelKey === undefined &&
      tool.record === undefined &&
      tool.enabled === true &&
      tool.authorize(this.identity) === true
    );
  }

  private authorizedSubagents(tool: AgentTool): boolean {
    return (
      tool !== null &&
      typeof tool === 'object' &&
      tool.name === SUBAGENT_TASK &&
      tool.enabled === true &&
      tool.readOnly === true &&
      tool.reportsActivity === true &&
      tool.fileOperation === undefined &&
      tool.record === undefined &&
      tool.mcpApproval === undefined &&
      tool.transientResult === undefined &&
      tool.available === undefined &&
      typeof tool.authorize === 'function' &&
      typeof tool.execute === 'function' &&
      tool.authorize(this.identity) === true
    );
  }

  private validFileTool(tool: AgentTool): boolean {
    if (!tool || typeof tool !== 'object' || !isFileTool(tool.name))
      return false;
    if (typeof tool.authorize !== 'function') return false;
    if (typeof tool.readOnly !== 'boolean') return false;
    if (typeof tool.available !== 'function') return false;
    if (tool.transientResult !== true || tool.reportsActivity !== true)
      return false;
    if (tool.mcpApproval !== undefined) return false;
    if (tool.fileOperation === 'read')
      return tool.name !== 'create_chat_file' && tool.readOnly === true;
    return (
      tool.fileOperation === 'create' &&
      tool.name === 'create_chat_file' &&
      tool.readOnly === false
    );
  }

  private register(tool: AgentTool) {
    const { name, description, inputSchema } = tool;
    if (
      !/^[a-zA-Z0-9_-]{1,64}$/.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      this.allowed.has(name)
    ) {
      throw new ToolError('tool-invalid');
    }
    this.allowed.set(name, tool);
    this.declarations.push({
      name,
      description,
      inputSchema: inputSchema.strict(),
    });
  }

  pageVisible(): boolean {
    return this.pages.reader.available?.() === true;
  }

  parallelKey(name: string, callId?: string): string | undefined {
    const tool = this.allowed.get(name);
    if (
      !tool ||
      tool === this.computer ||
      tool.readOnly !== true ||
      tool.transientResult
    )
      return undefined;
    if (tool === this.subagents) {
      if (!callId || !this.authorizedSubagents(tool)) return undefined;
      return `${SUBAGENT_TASK}:${callId}`;
    }
    if (tool.parallelKey !== undefined) return tool.parallelKey;
    return tool.available ||
      tool.record ||
      tool.mcpApproval ||
      tool.reportsActivity
      ? undefined
      : tool.name;
  }

  canReuse({ name, args }: ToolCall) {
    if (isFileTool(name) || isDeviceTool(name)) return false;
    const tool = this.allowed.get(name);
    if (
      !tool ||
      tool.available ||
      !this.authorized(tool) ||
      !json.safeParse(args).success
    )
      return false;
    const parsed = tool.inputSchema.strict().safeParse(args);
    return parsed.success && isDeepStrictEqual(parsed.data, args);
  }

  assertAuthorized() {
    for (const entry of this.allowed.values()) {
      if (!this.authorized(entry)) throw new ToolError('tool-denied');
    }
  }

  bindings(signal: AbortSignal, activities?: ActivitySource) {
    return this.declarations
      .filter((entry) => entry !== this.todos?.declaration)
      .map(({ name, description, inputSchema }) =>
        tool(
          (args, runtime) =>
            this.execute(
              runtime.toolCall?.id ?? '',
              name,
              args,
              signal,
              activities &&
                ((scope) =>
                  activities.bind(
                    'writer' in runtime ? runtime.writer : undefined,
                    scope,
                  )),
            ),
          { name, description, schema: inputSchema },
        ),
      );
  }

  // LangChain appends middleware tools after the explicit tool list.
  acceptsBindings(actual: readonly unknown[], explicit: readonly unknown[]) {
    return (
      actual.length === explicit.length + (this.todos ? 1 : 0) &&
      explicit.every((entry, index) => actual[index] === entry) &&
      (!this.todos || actual.at(-1) === this.todos.tool)
    );
  }

  // Native middleware executes directly in ToolNode, bypassing execute().
  // Bind execution and budget to the same one-shot call admitted by prepare.
  beforeNativeCall({ id, name, args }: ToolCall) {
    if (name !== WRITE_TODOS) return;
    if (
      !this.todos ||
      !id ||
      !this.calls.some(
        (entry) =>
          entry.id === id &&
          entry.name === name &&
          isDeepStrictEqual(entry.args, args),
      )
    )
      throw new ToolError('tool-denied');
    if (this.scheduled.has(id)) throw new ToolError('tool-duplicate');
    this.scheduled.add(id);
  }

  afterNativeCall(call: ToolCall, response: unknown) {
    if (call.name !== WRITE_TODOS) return;
    const update =
      response && typeof response === 'object' && 'update' in response
        ? response.update
        : undefined;
    if (
      !call.id ||
      !this.scheduled.has(call.id) ||
      !update ||
      typeof update !== 'object' ||
      !('todos' in update) ||
      !('messages' in update) ||
      !Array.isArray(update.messages) ||
      update.messages.length !== 1 ||
      !isDeepStrictEqual(update.todos, call.args.todos)
    )
      throw new ToolError('tool-failed');
    const [result] = update.messages;
    if (
      !ToolMessage.isInstance(result) ||
      result.name !== WRITE_TODOS ||
      result.tool_call_id !== call.id ||
      result.status === 'error' ||
      typeof result.content !== 'string' ||
      !this.validTodoCall(call, result.content)
    )
      throw new ToolError('tool-failed');
    this.charge(Buffer.byteLength(result.content), MAX_RESULT_BYTES);
    this.budget.recordResult(call.name, call.args, result.content);
  }

  validatedTodos(value: unknown) {
    return this.todos?.verify({ todos: value });
  }

  // Validate checkpoint evidence without invoking the framework tool again.
  validTodoCall(call: ToolCall, result: unknown) {
    if (
      !this.todos ||
      call.name !== WRITE_TODOS ||
      !call.id ||
      !/^[a-zA-Z0-9_.:-]{1,128}$/.test(call.id)
    )
      return false;
    const items = this.todos.verify(call.args);
    return (
      !!items && result === 'Updated todo list to ' + JSON.stringify(items)
    );
  }

  private authorized(tool: AgentTool) {
    if (tool === this.computer) return this.authorizedComputer(tool);
    if (tool === this.subagents) return this.authorizedSubagents(tool);
    if (isFileTool(tool.name) || tool.fileOperation !== undefined) {
      return (
        this.fileTools.has(tool) &&
        this.validFileTool(tool) &&
        tool.enabled === true &&
        tool.authorize(this.identity) === true
      );
    }
    return (
      tool.enabled === true &&
      tool.readOnly === true &&
      tool.authorize(this.identity) === true
    );
  }

  restoreCalls(ids: readonly string[]): void {
    const next = new Set<string>();
    for (const id of ids) {
      if (
        typeof id !== 'string' ||
        !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id) ||
        next.has(id) ||
        this.resumedIds.has(id)
      ) {
        throw new ToolError('tool-invalid');
      }
      next.add(id);
    }
    for (const id of next) this.resumedIds.add(id);
  }

  private charge(bytes: number, limit: number) {
    if (bytes > limit || !this.budget.charge(bytes))
      throw new ToolError('tool-limit');
  }

  // Validate one call's identity, JSON, size and schema in a fixed order.
  private parseCall(
    tool: ModelTool,
    { id, name, args }: ToolCall,
    charge: boolean,
  ): ValidatedCall {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(id)) {
      throw new ToolError('tool-invalid');
    }
    if (!json.safeParse(args).success) throw new ToolError('tool-invalid');
    const bytes = Buffer.byteLength(JSON.stringify(args));
    const limit =
      name === 'create_chat_file' ? MAX_FILE_INPUT_BYTES : MAX_INPUT_BYTES;
    if (charge) this.charge(bytes, limit);
    else if (bytes > limit) throw new ToolError('tool-limit');
    const parsed = tool.inputSchema.strict().safeParse(args);
    if (!parsed.success || !isDeepStrictEqual(parsed.data, args)) {
      throw new ToolError('tool-invalid');
    }
    return { id, name, args: parsed.data };
  }

  beginBatch() {
    this.batchStart = this.calls.length;
  }

  // Re-check a restored call without executing it.
  validateFileCall(call: ToolCall): boolean {
    try {
      const tool = this.allowed.get(call.name);
      if (
        !tool ||
        !isFileTool(call.name) ||
        !this.authorized(tool) ||
        !tool.available?.()
      )
        return false;
      this.parseCall(tool, call, false);
      return true;
    } catch {
      return false;
    }
  }

  // Validate the entire step before executing its first call. Never accept
  // coercion, defaulted fields or a nested schema silently stripping keys.
  prepare(request: ToolCall) {
    if (!this.budget.reserveTool()) throw new ToolError('tool-limit');
    const tool = this.allowed.get(request.name);
    let parsed: ValidatedCall;
    if (request.name === WRITE_TODOS && this.todos) {
      parsed = this.parseCall(this.todos.declaration, request, true);
      if (!this.todos.verify(parsed.args)) throw new ToolError('tool-invalid');
    } else {
      if (
        !tool ||
        !this.authorized(tool) ||
        (tool.available && !tool.available())
      )
        throw new ToolError('tool-denied');
      parsed = this.parseCall(tool, request, true);
    }
    if (
      this.calls.some((call) => call.id === parsed.id) ||
      this.resumedIds.has(parsed.id)
    ) {
      throw new ToolError('tool-duplicate');
    }
    if (
      this.calls
        .slice(this.batchStart)
        .some(
          (call) =>
            call.name === parsed.name &&
            (parsed.name === WRITE_TODOS ||
              isDeepStrictEqual(call.args, parsed.args)),
        )
    ) {
      throw new ToolError('tool-duplicate');
    }
    this.calls.push(parsed);
  }

  private async execute(
    id: string,
    name: string,
    args: unknown,
    runSignal: AbortSignal,
    bind?: (signal: AbortSignal) => StartActivity,
  ): Promise<string> {
    const call = this.calls.find(
      (entry) =>
        !this.scheduled.has(entry.id) &&
        entry.id === id &&
        entry.name === name &&
        isDeepStrictEqual(args, entry.args),
    );
    if (!call) throw new ToolError('tool-duplicate');
    this.scheduled.add(call.id);
    const tool = this.allowed.get(name);
    if (
      !tool ||
      !this.authorized(tool) ||
      (tool.available && !tool.available())
    )
      throw new ToolError('tool-denied');
    runSignal.throwIfAborted();
    // Only the exact trusted built-in instance keeps this binding.
    const subagent = tool === this.subagents;
    const deadline = toolDeadline(
      runSignal,
      tool.mcpApproval === true,
      tool === this.computer
        ? COMPUTER_USE_TIMEOUT_MS
        : subagent
          ? SUBAGENT_TASK_TIMEOUT_MS
          : undefined,
    );
    const { signal } = deadline;
    // Even a tool that ignores cancellation cannot hold the run open.
    try {
      let resultBudget = MAX_RESULT_BYTES;
      let activity: ToolActivity | undefined;
      let opened = false;
      if (subagent && !bind) throw new ToolError('tool-denied');
      const start: StartActivity | undefined =
        tool.reportsActivity && bind
          ? async (...parameters) => {
              if (opened) throw new ToolError('tool-duplicate');
              if ((parameters[0]?.kind === 'subagent') !== subagent)
                throw new ToolError('tool-denied');
              opened = true;
              activity = await bind(signal)(...parameters);
              return activity;
            }
          : undefined;
      const hooks: [
        start?: StartActivity,
        waiting?: Waiting,
        modelCallId?: string,
      ] =
        subagent || tool === this.computer || isFileTool(name)
          ? [start, undefined, call.id]
          : tool.mcpApproval
            ? tool.transientResult
              ? [start, deadline.waiting, call.id]
              : [start, deadline.waiting]
            : start
              ? [start]
              : [];
      const result = await waitForOperation(signal, () =>
        tool.execute(
          structuredClone(call.args),
          this.identity,
          signal,
          (text) => {
            signal.throwIfAborted();
            const bytes = Buffer.byteLength(text);
            this.charge(bytes, resultBudget);
            resultBudget -= bytes;
          },
          ...hooks,
        ),
      );
      deadline.check();
      const parsed = json.safeParse(result);
      if (
        !parsed.success ||
        parsed.data === null ||
        (typeof parsed.data === 'string' && !parsed.data.trim())
      ) {
        throw new ToolError('tool-failed');
      }
      const rawSerialized = JSON.stringify(parsed.data);
      const protectedResult = tool.transientResult === true;
      const serialized = protectedResult
        ? rawSerialized
        : this.pages.fit(rawSerialized, resultBudget, call.id, tool);
      this.charge(Buffer.byteLength(serialized), resultBudget);
      if (tool.record) {
        const record = tool.record;
        // Concurrent queries share one compare-and-swap history for this answer.
        this.recordTail = this.recordTail.then(() =>
          waitForOperation(signal, () =>
            activity
              ? record(call, serialized, signal, activity)
              : record(call, serialized, signal),
          ),
        );
        await this.recordTail;
      }
      deadline.check();
      this.budget.recordResult(name, call.args, rawSerialized);
      // Replace the placeholder only at the authorized provider boundary.
      return protectedResult ? REDACTED_TOOL_RESULT : serialized;
    } catch (error) {
      if (signal.aborted) throw new ToolError('tool-timeout');
      if (error instanceof ToolError) throw error;
      throw new ToolError('tool-failed');
    } finally {
      deadline.close();
    }
  }
}
