import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  mcpFailureSchema,
  mcpInvocationSchema,
  mcpResultSchema,
  mcpToolAlias,
  type McpFailure,
  type McpResult,
} from '@best/contracts';
import type { DiscoveredTool } from '@best/mcp-client';
import type {
  McpApprovalService,
  ApprovalLogin,
} from '../mcp/approval/index.js';
import type { CatalogBinding, CatalogSelection } from '../mcp/catalog/index.js';
import type { DeviceTurn } from '../mcp/device/index.js';
import type { ModelReference } from '../model/model.service.js';
import type { ApprovalSelection } from '../mcp/approval/plugin-approval.service.js';
import type { PluginChatRun } from './plugin-chat-run.js';
import type { AgentHistory } from '../runtime/conversation-state.js';
import type { Waiting } from '../runtime/tool-deadline.js';
import type { ToolActivity } from '../runtime/tool-activity.js';
import {
  type AgentIdentity,
  type AgentTool,
  ToolError,
} from '../runtime/tool-policy.js';

// An older channel cannot acknowledge the activity checkpoint or distinguish
// human waits. It must never fall back to the uninstrumented invoke method.
export function supportsApproval(device: DeviceTurn) {
  return (
    'invokeWithApproval' in device &&
    typeof device.invokeWithApproval === 'function'
  );
}

export type McpScope = {
  identity: Readonly<AgentIdentity>;
  reference: Readonly<ModelReference>;
  login: ApprovalLogin;
  history: AgentHistory;
  approvals: McpApprovalService;
  plugin?: PluginChatRun;
};
type Access = {
  binding: CatalogBinding;
  schema: DiscoveredTool;
  device?: DeviceTurn;
  visible(this: void): boolean;
  admitted(signal: AbortSignal): Promise<CatalogSelection | ApprovalSelection>;
  refresh(this: void, signal: AbortSignal): Promise<void>;
  disable(): void;
};

function denied(): never {
  throw new ToolError('tool-denied');
}

export function createMcpTool(scope: McpScope, access: Access): AgentTool {
  const { identity, reference, login, history, approvals, plugin } = scope;
  const { conversationId, assistantId } = identity;
  const { binding, schema, device, refresh } = access;
  const { tool, bindingKey } = binding;
  const { id: toolId, connectionId, serviceId, revision } = tool;
  const alias = mcpToolAlias(toolId);
  // ToolPolicy serializes calls per connection (remote reads share a
  // parallelKey; device and plugin tools never run in parallel). Keep only
  // one matched outcome until its exact model pair and independent public
  // activity ID are recorded.
  let outcome:
    | {
        selection: CatalogSelection | ApprovalSelection;
        ticket?: object;
        activity: ToolActivity;
        reason?: McpFailure['reason'];
        bytes?: number;
      }
    | undefined;
  return {
    name: alias,
    description: tool.description,
    inputSchema: schema.input.strict(),
    enabled: true,
    readOnly: true,
    ...(!device && !plugin && { parallelKey: 'remote:' + connectionId }),
    reportsActivity: true,
    mcpApproval: true,
    ...(plugin && !device && { transientResult: true as const }),
    authorize: (current) => current === identity,
    available: access.visible,
    async execute(args, current, signal, _charge, start, waiting, modelCallId) {
      if (current !== identity || outcome || !start || !waiting) denied();
      const selection = await access.admitted(signal);
      const authorize = async (s: AbortSignal) => {
        try {
          await refresh(s);
          return !s.aborted;
        } catch {
          return false;
        }
      };
      let activity: ToolActivity | undefined;
      let dispatched = false;
      let reviewed: 'invoke' | 'release' | undefined;
      const onWait: Waiting = (phase, active) => {
        waiting(phase, active);
        if (!active) reviewed = phase;
      };
      const pending = async (
        details: { service: string; name: string; inputCount: number },
        s: AbortSignal,
      ) => {
        s.throwIfAborted();
        if (
          activity ||
          details.name !== tool.name ||
          details.inputCount !== Object.keys(args).length
        )
          denied();
        activity = await start(
          {
            kind: 'mcp',
            name: tool.name,
            service: details.service,
            connection: device ? 'local' : 'remote',
            inputCount: details.inputCount,
          },
          refresh,
          'pending',
        );
        s.throwIfAborted();
        return activity.id;
      };
      const running = async (s: AbortSignal) => {
        if (!activity || dispatched || reviewed !== 'invoke') denied();
        s.throwIfAborted();
        await activity.running();
        await refresh(s);
        dispatched = true;
      };
      let raw: McpFailure | McpResult;
      let ticket: object | undefined;
      if (device) {
        if ('scope' in selection) denied();
        const callId = randomUUID();
        const request = mcpInvocationSchema.parse({
          conversationId,
          assistantId,
          callId,
          connectionId,
          serviceId,
          revision,
          toolId,
          arguments: args,
        });
        if (!isDeepStrictEqual(request.arguments, args)) denied();
        await pending(
          {
            name: tool.name,
            service: device.directory.connection.label,
            inputCount: Object.keys(args).length,
          },
          signal,
        );
        raw = await device.invokeWithApproval(
          request,
          signal,
          async (current, s) =>
            isDeepStrictEqual(current, binding) && (await authorize(s)),
          { running, waiting: onWait },
        );
        if (raw.callId !== callId) denied();
      } else if (plugin) {
        if (!modelCallId) denied();
        const run = {
          modelCallId,
          arguments: args,
          signal,
          authorize,
          pending,
          running,
          waiting: onWait,
          autoForEnabledTool: true as const,
        };
        if ('scope' in selection) {
          const released = await plugin.approvals.invokePlugin(selection, run);
          ticket = released.ticket;
          raw = released.result;
        } else {
          raw = await plugin.approvals.invokePersonal({
            ...run,
            login,
            turn: { conversationId, assistantId },
            reference,
            source: selection.source,
            selection: { toolId, bindingKey },
          });
        }
      } else {
        if ('scope' in selection) denied();
        raw = await approvals.invoke({
          login,
          turn: { conversationId, assistantId },
          reference,
          source: selection.source,
          selection: { toolId, bindingKey },
          arguments: args,
          signal,
          authorize,
          pending: async (details, s) => {
            await pending(details, s);
          },
          running,
          waiting: onWait,
          autoForEnabledTool: true as const,
        });
      }
      signal.throwIfAborted();
      if (!activity) denied();
      await refresh(signal);
      if ('reason' in raw) {
        if (plugin && !device) denied();
        const { reason } = mcpFailureSchema.parse(raw);
        outcome = { selection, activity, reason };
        access.disable();
        return {
          ok: false,
          reason:
            reason === 'execution' || reason === 'cancelled'
              ? 'unavailable'
              : reason,
          hint: 'No data available. Do not retry or invent numbers.',
        };
      }
      if (!dispatched || reviewed !== 'release') denied();
      const { output } = mcpResultSchema.parse(raw);
      const parsed = schema.output.strict().safeParse(output);
      if (
        !parsed.success ||
        !isDeepStrictEqual(parsed.data, output) ||
        !isDeepStrictEqual(output, raw.output)
      )
        denied();
      outcome = {
        selection,
        activity,
        bytes: Buffer.byteLength(JSON.stringify(output)),
        ticket,
      };
      return { ok: true, data: output };
    },
    async record(call, result, signal, activity) {
      if (
        !outcome ||
        !activity ||
        outcome.activity !== activity ||
        call.name !== alias
      )
        denied();
      const { selection, reason, bytes, ticket } = outcome;
      await refresh(signal);
      try {
        const pair = {
          name: alias,
          callId: call.id,
          args: structuredClone(call.args),
          result,
        };
        if ('scope' in selection) {
          if (!plugin || !ticket || reason) denied();
          await plugin.generation.recordPluginCall(
            ticket,
            { ...pair, activityId: activity.id },
            signal,
          );
        } else
          await history.recordCall(
            {
              id: toolId,
              source: selection.source,
              bindingKey,
              activityId: activity.id,
              ...pair,
              status:
                reason === 'execution' || reason === 'cancelled'
                  ? 'unavailable'
                  : (reason ?? 'ok'),
            },
            signal,
          );
        if (plugin && !device) plugin.stage(pair, activity.id);
      } catch {
        denied();
      }
      await refresh(signal);
      await activity.finish(
        !reason
          ? { status: 'completed', resultBytes: bytes }
          : reason === 'denied' || reason === 'cancelled'
            ? { status: reason }
            : { status: 'failed', error: reason },
      );
      outcome = undefined;
    },
  };
}
