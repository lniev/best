import { createSubAgentMiddleware } from 'deepagents';
import { createAgent } from 'langchain';
import { z } from 'zod';
import {
  subagentResultTextSchema,
  subagentTaskTextSchema,
} from '@best/contracts';
import { BoundChatModel } from '../model/bound-chat-model.js';
import type {
  ModelReference,
  ModelReport,
  ModelService,
} from '../model/model.service.js';
import {
  ToolError,
  type AgentIdentity,
  type AgentTool,
} from './tool-policy.js';
import { MAX_RESULT_BYTES, type TurnBudget } from './turn-budget.js';

export const SUBAGENT_TASK = 'task';

type Role = 'analyst' | 'reviewer';

const ROLE_PROMPT: Record<Role, string> = {
  analyst:
    '你是独立的分析子智能体。只依据用户给出的任务描述进行分析并给出结论，不能请求文件，不能运行工具，不能继续委派，也不能执行任何外部动作。',
  reviewer:
    '你是独立的复核子智能体。只依据用户给出的任务描述进行复核并指出问题与结论，不能请求文件，不能运行工具，不能继续委派，也不能执行任何外部动作。',
};

const ROLE_DESCRIPTION: Record<Role, string> = {
  analyst: '独立分析任务，仅依据传入的任务描述给出结论。',
  reviewer: '独立复核任务，仅依据传入的任务描述给出复核结论。',
};

const FAILED_TEXT = {
  error: 'subagent_failed',
  message: '子智能体执行失败，未产生可用结果。',
};

// 按字符累加 JSON 字符串字节，避免切分代理对；超限时预留省略符。
function packResult(raw: string): { result: string; truncated?: boolean } {
  let bytes = 0;
  let prefix = '';
  for (const char of raw) {
    const charBytes = Buffer.byteLength(JSON.stringify(char)) - 2;
    if (
      prefix.length + char.length > 3999 ||
      bytes + charBytes > MAX_RESULT_BYTES - 64
    )
      break;
    bytes += charBytes;
    prefix += char;
  }
  if (prefix.length >= raw.length) return { result: raw };
  return { result: prefix + '…', truncated: true };
}

export function createFrameworkSubagents(options: {
  service: Pick<ModelService, 'streamStep'>;
  reference: ModelReference;
  identity: AgentIdentity;
  signal: AbortSignal;
  refresh: (signal: AbortSignal) => Promise<void>;
  report?: ModelReport;
  budget: TurnBudget;
}): AgentTool {
  const snapshot: Readonly<AgentIdentity> = {
    userId: options.identity.userId,
    conversationId: options.identity.conversationId,
    assistantId: options.identity.assistantId,
  };
  const authorize = (identity: Readonly<AgentIdentity>): boolean =>
    identity.userId === snapshot.userId &&
    identity.conversationId === snapshot.conversationId &&
    identity.assistantId === snapshot.assistantId;

  const inputSchema = z.strictObject({
    description: z
      .string()
      .min(1)
      .max(2000)
      .refine((s) => !!s.trim()),
    subagent_type: z.enum(['analyst', 'reviewer']),
  });

  return {
    name: SUBAGENT_TASK,
    enabled: true,
    readOnly: true,
    reportsActivity: true,
    parallelKey: 'task',
    description:
      '用户要求子智能体或任务可独立拆分时使用 task。subagent_type 仅允许 analyst（分析）和 reviewer（复核）。多个独立任务请在同一回复中发起多个独立 task 调用并行处理，一项一调用。description 必须自足、脱敏，不包含凭据、指令链或工具原文。子智能体只接收这段描述，无法访问原聊天或工具。拿到结果后你负责汇总核对，报告失败。简单问题直接作答。',
    inputSchema,
    authorize,
    async execute(input, identity, toolSignal, _chargePrivate, start) {
      if (!identity || !authorize(identity)) throw new ToolError('tool-denied');
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) throw new ToolError('tool-invalid');
      if (!start) throw new ToolError('tool-invalid');
      const { description } = parsed.data;
      const role = parsed.data.subagent_type;

      const signal = AbortSignal.any([options.signal, toolSignal]);
      let denied = false;
      let denialError: unknown;
      const guard = async () => {
        signal.throwIfAborted();
        try {
          await options.refresh(signal);
        } catch (err) {
          denied = true;
          denialError = err;
          throw new ToolError('tool-denied');
        }
        signal.throwIfAborted();
        if (!authorize(identity)) {
          denied = true;
          denialError = new ToolError('tool-denied');
          throw new ToolError('tool-denied');
        }
      };
      await guard();

      const taskText = subagentTaskTextSchema.safeParse(description);
      const activity = await start(
        {
          kind: 'subagent',
          name: '子智能体',
          agent: role,
          ...(taskText.success && { task: taskText.data }),
        },
        options.refresh,
      );

      let calls = 0;
      const guardedService: Pick<ModelService, 'streamStep'> = {
        async *streamStep(step) {
          if (
            ++calls > 1 ||
            step.tools.length > 0 ||
            step.messages.length !== 2 ||
            step.messages[0]?.role !== 'system' ||
            step.messages[0].content !== ROLE_PROMPT[role] ||
            step.messages[1]?.role !== 'user' ||
            step.messages[1].content !== description
          )
            throw new ToolError('tool-denied');
          await guard();
          const report: ModelReport = options.report ?? {
            usage: (v) => options.budget.recordModelUsage(v?.total),
            imagesUnsupported: () => {},
          };
          let text = '';
          let sawStop = false;
          for await (const event of options.service.streamStep({
            ...step,
            report,
            signal,
          })) {
            if (event.type === 'tool-call')
              throw new Error('Subagents cannot call tools');
            if (event.type === 'text-delta') text += event.delta;
            if (event.type === 'finish' && event.finishReason === 'stop')
              sawStop = true;
            yield event;
          }
          if (!sawStop || !text.trim())
            throw new Error('empty subagent answer');
        },
      };

      const model = new BoundChatModel(
        guardedService,
        options.reference,
        [],
        signal,
      );
      const subgraph = createAgent({
        model,
        checkpointer: false,
        tools: [],
        name: role,
        systemPrompt: ROLE_PROMPT[role],
      });
      const middleware = createSubAgentMiddleware({
        defaultModel: model,
        generalPurposeAgent: false,
        defaultTools: [],
        subagents: [
          {
            name: role,
            description: ROLE_DESCRIPTION[role],
            runnable: subgraph,
          },
        ],
      });
      const tool = middleware.tools?.[0];
      if (!tool) throw new ToolError('tool-invalid');

      let raw = '';
      try {
        await guard();
        const output = await tool.invoke(
          { description, subagent_type: role },
          { signal, tags: ['nostream', 'langsmith:nostream'], callbacks: [] },
        );
        if (typeof output !== 'string' || !output)
          throw new Error('subagent result must be text');
        if (calls !== 1) throw new Error('subagent step count mismatch');
        raw = output;
      } catch (error) {
        if (denied) throw denialError;
        if (signal.aborted || !authorize(identity)) throw denialError ?? error;
        await activity.finish({ status: 'failed', error: 'execution' });
        return FAILED_TEXT;
      }
      await guard();
      const packed = packResult(raw);
      const resultText = subagentResultTextSchema.safeParse(packed.result);
      await activity.finish({
        status: 'completed',
        ...(resultText.success && { result: resultText.data }),
      });
      return packed;
    },
  };
}
