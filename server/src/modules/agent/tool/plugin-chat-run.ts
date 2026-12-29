import { isDeepStrictEqual } from 'node:util';
import type { ChatActivityPart } from '@best/contracts';
import type { ModelMessage } from 'ai';
import type { ConversationService } from '../conversation/conversation.service.js';
import type { HistoryCall } from '../conversation/tool-history.js';
import type {
  ApprovalSelection,
  ChatApprovals,
} from '../mcp/approval/plugin-approval.service.js';
import type { ModelStepInput } from '../model/model.service.js';
import { fitModelContext } from '../model/context-window.js';
import { ToolError } from '../runtime/tool-policy.js';
import type { PluginSession } from '../plugin/plugin-http.js';
import type { RefreshActivity } from '../runtime/tool-activity.js';

export type PluginGeneration = Extract<
  Awaited<ReturnType<ConversationService['beginPluginGeneration']>>,
  { kind: 'started' }
>;

function check(value: unknown): asserts value {
  if (!value) throw new ToolError('tool-denied');
}

// BoundChatModel emits text messages, function batches and one text result
// per tool message. Keep the exact expected wire shape local to this step.
function expectedMessages(
  messages: readonly ModelMessage[],
  batch: Map<string, HistoryCall>,
) {
  const called = new Set<string>(),
    returned = new Set<string>();
  const expected = messages.map((message) => {
    if (typeof message.content === 'string')
      return { role: message.role, content: message.content };
    if (message.role === 'assistant') {
      const calls = message.content.map((part) => {
        check(part.type === 'tool-call');
        const id = part.toolCallId;
        const matched = batch.get(id);
        if (matched) {
          check(
            !called.has(id) &&
              matched.name === part.toolName &&
              isDeepStrictEqual(part.input, matched.args),
          );
          called.add(id);
        }
        return {
          type: 'function',
          id,
          function: {
            name: part.toolName,
            arguments: JSON.stringify(part.input),
          },
        };
      });
      return { role: 'assistant', content: null, tool_calls: calls };
    }
    check(message.role === 'tool' && message.content.length === 1);
    const [part] = message.content;
    check(part.type === 'tool-result' && part.output.type === 'text');
    const id = part.toolCallId;
    const matched = batch.get(id);
    if (matched) {
      check(
        called.has(id) &&
          !returned.has(id) &&
          matched.name === part.toolName &&
          matched.result === part.output.value,
      );
      returned.add(id);
    }
    return { role: 'tool', tool_call_id: id, content: part.output.value };
  });
  check(called.size === batch.size && returned.size === batch.size);
  return expected;
}

// Each owner, registration and result lives for exactly one HTTP turn.
// The graph only sees a fixed placeholder. A released pair is substituted
// solely in the request that consumes its independent model permission.
export class PluginChatRun {
  private readonly selections = new Map<string, ApprovalSelection>();
  private readonly pending = new Map<string, HistoryCall>();
  private readonly sent = new Set<string>();
  private readonly activities = new Map<string, string>();
  private readonly completed = new Map<string, ChatActivityPart>();
  private closed = false;
  constructor(
    readonly generation: PluginGeneration,
    readonly approvals: ChatApprovals,
    private readonly session: PluginSession,
    private readonly lifetime: AbortSignal,
    private readonly revoke: () => void,
  ) {}

  private live() {
    check(!this.closed);
    this.lifetime.throwIfAborted();
    this.session.assertLive();
    for (const entry of this.selections.values())
      entry.registration.assertLive();
  }

  async select(linkId: string) {
    this.live();
    check(!this.selections.has(linkId));
    const selection = await this.generation.select(linkId, this.lifetime);
    try {
      this.live();
      selection.registration.assertLive();
      check(
        selection.scope.pin.linkId === linkId && !this.selections.has(linkId),
      );
      selection.registration.signal.addEventListener('abort', this.revoke, {
        once: true,
      });
      this.selections.set(linkId, selection);
      return selection;
    } catch (error) {
      selection.registration.unregister();
      throw error;
    }
  }

  async verify(selection: ApprovalSelection, signal: AbortSignal) {
    this.live();
    const linkId = selection.scope.pin.linkId;
    check(this.selections.get(linkId) === selection);
    const actual = await this.generation.select(linkId, signal);
    try {
      this.live();
      actual.registration.assertLive();
      check(
        isDeepStrictEqual(actual.scope, selection.scope) &&
          isDeepStrictEqual(actual.binding, selection.binding),
      );
    } finally {
      actual.registration.unregister();
    }
  }

  stage(call: HistoryCall, activityId: string) {
    this.live();
    check(
      !this.pending.has(call.callId) &&
        !this.sent.has(call.callId) &&
        !this.activities.has(activityId),
    );
    this.pending.set(call.callId, structuredClone(call));
    this.activities.set(activityId, call.callId);
  }

  hold(part: ChatActivityPart) {
    if (
      part.data.kind !== 'mcp' ||
      part.data.connection !== 'remote' ||
      part.data.status !== 'completed'
    )
      return false;
    this.live();
    const id = this.activities.get(part.id);
    check(id && this.pending.has(id) && !this.completed.has(part.id));
    this.completed.set(part.id, structuredClone(part));
    return true;
  }

  ready() {
    const parts: ChatActivityPart[] = [];
    for (const [activityId, part] of this.completed) {
      const id = this.activities.get(activityId);
      if (id && this.sent.has(id)) {
        this.completed.delete(activityId);
        parts.push(part);
      }
    }
    return parts;
  }

  assertComplete() {
    this.live();
    check(
      !this.pending.size &&
        !this.completed.size &&
        this.activities.size === this.sent.size,
    );
  }

  step(input: ModelStepInput, refresh: RefreshActivity): ModelStepInput {
    this.live();
    check(isDeepStrictEqual(input.reference, this.generation.reference));
    const batch = new Map(this.pending);
    const messages: ModelMessage[] = [];
    for (const message of input.messages) {
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        const content = message.content.filter(
          (p) => p.type !== 'tool-call' || !this.sent.has(p.toolCallId),
        );
        if (content.length) messages.push({ ...message, content });
      } else if (message.role === 'tool') {
        const content = message.content
          .filter(
            (p) => p.type !== 'tool-result' || !this.sent.has(p.toolCallId),
          )
          .map((part) => {
            if (part.type !== 'tool-result') return part;
            const call = batch.get(part.toolCallId);
            if (!call) return part;
            check(
              part.toolName === call.name &&
                part.output.type === 'text' &&
                part.output.value === '{"redacted":true}',
            );
            return {
              ...part,
              output: { type: 'text' as const, value: call.result },
            };
          });
        if (content.length) messages.push({ ...message, content });
      } else messages.push(message);
    }
    const expected = expectedMessages(messages, batch);
    // Substituted tool results are the only real (unredacted) content sent.
    // Re-check the real token cost here without mutating, redacting or
    // logging it; -1 only rejects an over-budget request.
    if (batch.size) fitModelContext(messages, -1, input.reference, input.tools);
    let used = false;
    return {
      ...input,
      messages,
      beforeSend: async (reference, body, signal) => {
        check(!used && isDeepStrictEqual(reference, this.generation.reference));
        used = true;
        this.live();
        check(isDeepStrictEqual(body, expected));
        await refresh(signal);
        await this.session.assertCurrent();
        const commit = batch.size
          ? await this.approvals.beforeModel(
              reference,
              structuredClone([...batch.values()]),
              signal,
            )
          : undefined;
        check(!batch.size || typeof commit === 'function');
        let consumed = false;
        return () => {
          check(!consumed && this.pending.size === batch.size);
          consumed = true;
          signal.throwIfAborted();
          this.live();
          for (const [id, call] of batch) {
            check(this.pending.get(id) === call && !this.sent.has(id));
            this.pending.delete(id);
            this.sent.add(id);
          }
          // Mark the batch unusable even when its final synchronous guard
          // refuses. Do not let a failed attempt publish completion.
          try {
            commit?.();
          } catch (error) {
            this.close();
            throw error;
          }
        };
      },
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear();
    this.completed.clear();
    this.activities.clear();
    this.sent.clear();
    try {
      this.approvals.close();
    } finally {
      for (const selection of this.selections.values()) {
        selection.registration.signal.removeEventListener('abort', this.revoke);
        selection.registration.unregister();
      }
      this.selections.clear();
    }
  }
}
