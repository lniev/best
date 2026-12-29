import {
  TODO_ACTIVITY,
  type CloudAttachment,
  type ChatTodoList,
} from '@best/contracts';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  AIMessage,
  AIMessageChunk,
  HumanMessage,
} from '@langchain/core/messages';
import { LangChainTracer } from '@langchain/core/tracers/tracer_langchain';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { createDeepAgent } from 'deepagents';
import { createMiddleware, MiddlewareError } from 'langchain';
import {
  CheckpointService,
  createAttempt,
} from '../checkpoint/checkpoint.service.js';
import { BoundChatModel } from '../model/bound-chat-model.js';
import { frameworkContext } from './framework-context.js';
import {
  createFrameworkSubagents,
  SUBAGENT_TASK,
} from './framework-subagents.js';
import { createFrameworkTodos, WRITE_TODOS } from './framework-todos.js';
import {
  ModelError,
  ModelService,
  TURN_TIMEOUT_MS,
  type ModelReference,
  type ModelReport,
} from '../model/model.service.js';
import {
  type ConversationInput,
  type RestoredTurn,
  prepareInput,
  questionId,
  readAttempt,
} from './conversation-state.js';
import {
  type AgentSkills,
  createSkillSession,
  READ_SKILL,
  READ_RESOURCE,
} from './skill-session.js';
import type { PluginChatRun } from '../tool/plugin-chat-run.js';
import type { McpSession } from '../tool/mcp-run.js';
import type { TurnFiles } from '../files/turn-files.js';
import type { ComputerTurn } from '../computer-use/turn.js';
import { ReadToolRegistry, isReadAlias } from '../tool/read-gateway.js';
import { waitForOperation } from './wait-for-operation.js';
import { createActivitySource, type ActivityEvent } from './tool-activity.js';
import {
  type AgentIdentity,
  type AgentTool,
  isFileTool,
  ToolError,
  ToolPolicy,
} from './tool-policy.js';
import {
  TurnBudget,
  ReadQueue,
  MAX_TOOL_CALLS,
  GRAPH_RECURSION_LIMIT,
} from './turn-budget.js';
import {
  recoverTurn,
  resumeDeltas,
  type TurnRecovery,
} from './turn-recovery.js';

export type { AgentIdentity, AgentTool };
export type { AgentHistory } from './conversation-state.js';
export type { AgentSkills, SkillReference } from './skill-session.js';
export const AGENT_TOOLS = Symbol('AGENT_TOOLS');

export type AgentInput = ConversationInput & {
  persistSummary?: true;
  activities?: true;
  subagents?: true;
  attachments?: readonly CloudAttachment[];
  files?: TurnFiles;
  computer?: ComputerTurn;
  report?: ModelReport & {
    modelDuration?(ms: number): void;
    subagentUsage?: ModelReport['usage'];
  };
  plugin?: PluginChatRun;
  mcp?: (
    identity: Readonly<AgentIdentity>,
    signal: AbortSignal,
  ) => Promise<McpSession | undefined>;
  skills?: AgentSkills;
  reference: ModelReference;
  signal: AbortSignal;
  recovery?: TurnRecovery;
  runOwner?: string;
};

type Failure =
  ToolError['reason'] | 'upstream' | 'unavailable' | 'timeout' | 'rate-limit';

export type AgentEvent =
  | ActivityEvent
  | { type: 'start' }
  | { type: 'step-start'; step: number }
  | { type: 'tool-result'; step: number }
  | { type: 'text-delta'; delta: string }
  | { type: 'finish'; finishReason: 'stop' }
  | { type: 'abort' }
  | { type: 'error'; reason: Failure };

function failureReason(
  error: unknown,
  cancelled: boolean,
  timedOut: boolean,
): Failure | 'abort' {
  if (cancelled) return 'abort';
  if (timedOut) return 'timeout';
  if (error instanceof AggregateError)
    return failureReason(error.errors[0], false, false);
  if (error instanceof MiddlewareError)
    return failureReason(error.cause, false, false);
  if (error instanceof ToolError) return error.reason;
  if (error instanceof ModelError) {
    if (error.rateLimited) return 'rate-limit';
    return error.kind === 'aborted' ? 'abort' : error.kind;
  }
  return 'upstream';
}

// Deep Agents replaces built-ins by middleware name. An empty tools array
// alone still registers filesystem tools and the default subagent tools.
// Disable unauthorized defaults (filesystem, patch tool calls). The native
// subAgentMiddleware is replaced below with the permission-bound task tool,
// so createDeepAgent({tools}) does not receive task (TOOL_NAME_COLLISION).
const disabled = [
  'FilesystemMiddleware',
  'patchToolCallsMiddleware',
].map((name) => createMiddleware({ name }));

function checkPrivacy() {
  // Block opt-in tracing and console dumps even if the host was misconfigured.
  if (
    LangChainTracer.getTraceableRunTree()?.tracingEnabled ||
    [
      'LANGSMITH_TRACING_V2',
      'LANGSMITH_TRACING',
      'LANGCHAIN_TRACING_V2',
      'LANGCHAIN_TRACING',
      'LANGCHAIN_VERBOSE',
    ].some((key) => process.env[key] === 'true')
  )
    throw new ModelError('unavailable');
}

@Injectable()
export class DeepAgentService {
  private readonly logger = new Logger(DeepAgentService.name);

  constructor(
    @Inject(ModelService)
    private readonly model: Pick<ModelService, 'streamStep'>,
    @Inject(AGENT_TOOLS) private readonly tools: readonly AgentTool[],
    @Inject(CheckpointService)
    private readonly checkpoints: Pick<CheckpointService, 'open'>,
    @Optional()
    @Inject(ReadToolRegistry)
    private readonly registry = new ReadToolRegistry(),
  ) {}

  async *run(input: AgentInput): AsyncGenerator<AgentEvent, void, void> {
    const { userId, conversationId, assistantId, reference } = input;
    const started = performance.now();
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS);
    let steps = 0;
    let stepMs = 0;
    let toolMs = 0;
    let stopped = false;
    const budget = new TurnBudget();
    let finishOnly = false;
    let reason: Failure | 'closed' | 'stop' | 'abort' = 'closed';
    try {
      yield { type: 'start' };
      signal.throwIfAborted();
      checkPrivacy();
      const identity = Object.freeze({ userId, conversationId, assistantId });
      if (input.computer) {
        if (
          !input.activities ||
          input.mcp ||
          input.plugin ||
          input.recovery ||
          input.runOwner
        )
          throw new ToolError('tool-denied');
        if (
          this.tools.some(
            (tool) =>
              tool.name === 'computer_use' || tool.name === 'browser_use',
          )
        )
          throw new ToolError('tool-denied');
      }
      // 电脑操作轮使用独立内存图：原始截图与坐标结果绝不写入 PostgreSQL，
      // 但仍在内存中保留 checkpoint，供 prepareInput、refreshHistory 与
      // readAttempt 做最终一致性读取。
      const saver = input.computer
        ? createAttempt(new MemorySaver(), {
            ...identity,
            previousAssistantId: input.previousAssistantId,
          })
        : await this.checkpoints
            .open({
              ...identity,
              previousAssistantId: input.previousAssistantId,
              ...(input.runOwner && { runOwner: input.runOwner }),
            })
            .catch(() => {
              throw new ModelError('unavailable');
            });
      signal.throwIfAborted();
      if (
        this.tools.some(
          (tool) =>
            tool.reportsActivity ||
            tool.mcpApproval ||
            isFileTool(tool.name) ||
            tool.fileOperation !== undefined ||
            isReadAlias(tool.name) ||
            tool.name === READ_RESOURCE ||
            tool.name === READ_SKILL ||
            tool.name === SUBAGENT_TASK,
        )
      )
        throw new ToolError('tool-denied');
      if (input.files && input.plugin) throw new ToolError('tool-denied');
      const open = input.mcp;
      const mcp = open
        ? await waitForOperation(signal, () => open(identity, signal))
        : undefined;
      if (mcp && !input.activities) throw new ToolError('tool-denied');
      const reads =
        input.skills &&
        this.registry.session(identity, reference, input.skills, input.history);
      const refreshHistory = async () => {
        try {
          await waitForOperation(signal, () => input.history.refresh(signal));
        } catch {
          throw new ToolError('tool-denied');
        }
      };
      const managed = input.persistSummary && !input.plugin && !input.computer;
      const canDelegate = managed && input.subagents === true;
      const activities =
        input.activities || canDelegate ? createActivitySource() : undefined;
      const resume = input.recovery?.resume;
      const resumedSkill = resume?.skillActivated
        ? { paths: [] as string[], activated: true }
        : undefined;
      if (resumedSkill && input.skills?.mode !== 'fixed')
        throw new ToolError('skill-unavailable');
      const skills = createSkillSession(
        input.skills,
        identity,
        signal,
        reads,
        () => finishOnly,
        refreshHistory,
        activities,
        mcp,
        resumedSkill,
      );
      const todos =
        managed && input.activities ? createFrameworkTodos() : undefined;
      const report: ModelReport | undefined = input.report && {
        usage: (value) => {
          budget.recordModelUsage(value?.total);
          input.report?.usage(value);
        },
        imagesUnsupported: () => input.report?.imagesUnsupported(),
      };
      const subagents =
        canDelegate
          ? createFrameworkSubagents({
              service: this.model,
              reference,
              identity,
              signal,
              refresh: (live) => input.history.refresh(live),
              report: input.report?.subagentUsage
                ? {
                    usage: (value) => {
                      budget.recordModelUsage(value?.total);
                      input.report?.subagentUsage?.(value);
                    },
                    imagesUnsupported: () => input.report?.imagesUnsupported(),
                  }
                : report,
              budget,
            })
          : undefined;
      const policy = new ToolPolicy(
        [...this.tools, ...skills.tools],
        identity,
        budget,
        input.files,
        input.computer,
        todos,
        subagents,
      );
      const plugin = input.plugin;
      if ((plugin && input.attachments) || (input.recovery?.resume && plugin))
        throw new ToolError('tool-denied');
      let partial = '';
      const authorized = new Map<string, RestoredTurn>();
      const context = managed
        ? frameworkContext(
            this.model,
            reference,
            questionId(assistantId),
            signal,
            refreshHistory,
            report,
          )
        : undefined;
      let taskList: ChatTodoList | undefined;
      const model = new BoundChatModel(
        plugin
          ? {
              streamStep: (step) =>
                this.model.streamStep(
                  plugin.step(step, (current) =>
                    input.history.refresh(current),
                  ),
                ),
            }
          : resume
            ? {
                streamStep: (step) => {
                  const stream = this.model.streamStep(step);
                  // The summary request never has an assistant prefix.
                  return partial &&
                    step.messages.some(
                      (m) => m.role === 'assistant' && m.content === partial,
                    )
                    ? resumeDeltas(stream, partial)
                    : stream;
                },
              }
            : this.model,
        reference,
        policy.declarations,
        signal,
        {
          questionId: questionId(assistantId),
          attachments: input.attachments,
          files: input.files,
          computer: input.computer,
          ...(plugin ? {} : { refreshHistory, authorized }),
          frameworkContext: !!context,
          report: context?.report ?? report,
        },
      );
      const tools = policy.bindings(signal, activities);
      const taskTools = tools.filter((t) => t.name === SUBAGENT_TASK);
      const queue = new ReadQueue();
      const limits = createMiddleware({
        name: 'BestChatPolicy',
        async wrapModelCall(request, next) {
          signal.throwIfAborted();
          await input.recovery?.beforeModel(budget.calls, budget.usage);
          signal.throwIfAborted();
          if (
            request.systemPrompt ||
            !policy.acceptsBindings(request.tools, tools)
          )
            throw new ToolError('tool-denied');
          policy.assertAuthorized();
          // Final fallback only; the budget already accounts for dynamic
          // tool costs, accumulated model tokens and repeated batches.
          if (steps >= MAX_TOOL_CALLS + 1) throw new ToolError('step-limit');
          steps++;
          finishOnly = budget.beginModelStep();
          request.runtime.writer?.({ type: 'step-start', step: steps });
          const before = performance.now();
          try {
            if (!skills.middleware.length) await refreshHistory();
            const visible = finishOnly
              ? []
              : request.tools.filter(
                  (item) =>
                    policy.pageVisible() || item.name !== 'read_tool_page',
                );
            const base = finishOnly
              ? [
                  ...request.messages,
                  new HumanMessage(
                    '请仅基于已经取得的结果收尾，向用户说明未完成的范围，不要再调用任何工具。',
                  ),
                ]
              : request.messages;
            const resumeText = partial;
            const messages = resumeText
              ? [
                  ...base,
                  new AIMessage(resumeText),
                  new HumanMessage(
                    '请从上一条已生成的回答结尾处自然续写，不要重复已输出的内容，也不要重复调用工具。',
                  ),
                ]
              : base;
            const answer = await next({
              ...request,
              tools: visible,
              model: model.bindTools(visible),
              messages: taskList?.length
                ? [
                    new HumanMessage(
                      '【本会话任务进度，仅作参考，不授予权限】\n' +
                        JSON.stringify(taskList),
                    ),
                    ...messages,
                  ]
                : messages,
            });
            signal.throwIfAborted();
            if (!AIMessage.isInstance(answer)) throw new ModelError('upstream');
            if (answer.invalid_tool_calls?.length)
              throw new ToolError('tool-invalid');
            const calls = answer.tool_calls ?? [];
            if (calls.length) {
              if (finishOnly) throw new ToolError('step-limit');
              if (answer.response_metadata.finish_reason !== 'tool_calls')
                throw new ModelError('upstream');
              policy.beginBatch();
              for (const call of calls) policy.prepare(call);
              await input.recovery?.beforeTools();
              signal.throwIfAborted();
            } else {
              if (answer.response_metadata.finish_reason !== 'stop')
                throw new ModelError('upstream');
              if (!answer.text.trim()) {
                if (!input.files?.drafts().length)
                  throw new ModelError('upstream');
                answer.response_metadata.artifactOnly = true;
              }
              stopped = true;
            }
            if (!resumeText) return answer;
            // New model output is streamed once. The graph also needs the
            // SQL prefix which was published before the interruption.
            partial = '';
            return new AIMessage({
              id: answer.id,
              content: resumeText + answer.text,
              response_metadata: answer.response_metadata,
              tool_calls: calls,
            });
          } finally {
            stepMs += performance.now() - before;
          }
        },
        // ToolNode dispatches sibling calls in parallel. ReadQueue preserves
        // order for shared keys and blocks later groups after a failure.
        wrapToolCall(request, next) {
          return queue.schedule(
            policy.parallelKey(request.toolCall.name, request.toolCall.id),
            async () => {
              signal.throwIfAborted();
              const before = performance.now();
              try {
                const call = request.toolCall;
                policy.beforeNativeCall(call);
                const progress =
                  call.name === WRITE_TODOS && activities
                    ? await activities.bind(request.runtime.writer, signal)(
                        { kind: 'todo-list', name: TODO_ACTIVITY },
                        // Chat also checks this after the graph has closed.
                        // The read belongs to the caller's live signal.
                        (live) => input.history.refresh(live),
                      )
                    : undefined;
                const response = await next(request);
                signal.throwIfAborted();
                policy.afterNativeCall(call, response);
                if (call.name === WRITE_TODOS) {
                  taskList = policy.validatedTodos(call.args.todos);
                  if (!taskList) throw new ToolError('tool-invalid');
                  await progress?.finish({
                    status: 'completed',
                    todos: taskList,
                  });
                }
                request.runtime.writer?.({ type: 'tool-result', step: steps });
                return response;
              } finally {
                toolMs += performance.now() - before;
              }
            },
          );
        },
      });
      const agent = createDeepAgent({
        model,
        tools: tools.filter((t) => t.name !== SUBAGENT_TASK),
        checkpointer: saver.checkpointer,
        middleware: [
          ...disabled,
          // Replace the native subAgentMiddleware; tools: [] still masks the
          // default task tool when the policy did not bind one.
          createMiddleware({ name: 'subAgentMiddleware', tools: taskTools }),
          context?.middleware ??
            createMiddleware({ name: 'SummarizationMiddleware' }),
          limits,
          ...skills.middleware,
          ...(todos ? [todos.middleware] : []),
        ],
      });
      const {
        messages,
        configurable,
        frameworkHistorySafe,
        todos: preparedTodos,
      } = await prepareInput(
        agent.graph,
        saver,
        input,
        policy,
        signal,
        authorized,
      );
      signal.throwIfAborted();
      context?.restore(frameworkHistorySafe);
      taskList = preparedTodos;
      let text = '';
      const graphMessages = [...messages];
      if (resume) {
        const recovered = await recoverTurn(
          agent.graph,
          saver,
          input,
          resume,
          policy,
          signal,
          input.files,
        );
        signal.throwIfAborted();
        taskList = recovered.todos ?? taskList;
        resumedSkill?.paths.push(...recovered.paths);
        await refreshHistory();
        signal.throwIfAborted();
        const unsent = recovered.text.slice(resume.content.length);
        partial = resume.content.slice(recovered.text.length);
        text = resume.content + unsent;
        steps = recovered.steps;
        if (unsent) yield { type: 'text-delta', delta: unsent };
        if (recovered.complete) {
          await refreshHistory();
          reason = 'stop';
          yield { type: 'finish', finishReason: 'stop' };
          return;
        }
        graphMessages.push(...recovered.messages);
      }
      const stream = await agent.stream(
        { messages: graphMessages, ...(todos && { todos: taskList ?? [] }) },
        {
          configurable,
          recursionLimit: GRAPH_RECURSION_LIMIT,
          durability: 'sync',
          streamMode: ['messages', 'custom'],
          signal,
          callbacks: [],
        },
      );
      for await (const [mode, data] of stream) {
        signal.throwIfAborted();
        if (mode === 'custom') {
          const notification = activities?.take(data);
          if (notification) {
            // Never resume a blocked tool on iterator.return() or revocation.
            let consumed = false;
            try {
              yield notification.event;
              consumed = true;
              notification.acknowledge();
            } finally {
              if (!consumed) controller.abort();
            }
            continue;
          }
          if (
            data &&
            typeof data === 'object' &&
            'step' in data &&
            typeof data.step === 'number' &&
            'type' in data &&
            (data.type === 'step-start' || data.type === 'tool-result')
          )
            yield { type: data.type, step: data.step };
        } else {
          const [chunk, metadata] = data;
          if (
            metadata.langgraph_node === 'model_request' &&
            metadata.lc_agent_name !== 'analyst' &&
            metadata.lc_agent_name !== 'reviewer' &&
            metadata.ls_agent_type !== 'subagent' &&
            AIMessageChunk.isInstance(chunk) &&
            typeof chunk.content === 'string' &&
            chunk.content
          ) {
            text += chunk.content;
            yield { type: 'text-delta', delta: chunk.content };
          }
        }
      }
      signal.throwIfAborted();
      if (!stopped) throw new ModelError('upstream');
      const saved = await readAttempt(agent.graph, saver, assistantId);
      signal.throwIfAborted();
      if (
        !saved ||
        saved.last.question.text !== input.question ||
        saved.last.text !== text
      )
        throw new ModelError('upstream');
      reason = 'stop';
      input.report?.modelDuration?.(stepMs);
      yield { type: 'finish', finishReason: 'stop' };
    } catch (error) {
      reason = failureReason(
        error,
        input.signal.aborted,
        controller.signal.aborted,
      );
      yield reason === 'abort' ? { type: 'abort' } : { type: 'error', reason };
    } finally {
      clearTimeout(timer);
      if (reason === 'closed') {
        if (input.signal.aborted) reason = 'abort';
        else if (controller.signal.aborted) reason = 'timeout';
      }
      controller.abort();
      input.computer?.close();
      this.logger.log({
        assistantId,
        steps,
        stepMs: Math.round(stepMs),
        toolMs: Math.round(toolMs),
        durationMs: Math.round(performance.now() - started),
        reason,
      });
    }
  }
}
