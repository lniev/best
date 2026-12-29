import { isDeepStrictEqual } from 'node:util';
import { mcpToolAlias } from '@best/contracts';
import { successSchema } from '../../conversation/history-schema.js';
import type { PluginEnvelope } from '../../conversation/plugin-chat-proof.js';
import {
  releasedRecord,
  type ReleasedPluginCall,
} from '../../conversation/plugin-history.js';
import type { HistoryCall } from '../../conversation/tool-history.js';
import type { ModelReference } from '../../model/model.service.js';
import { waitForOperation } from '../../runtime/wait-for-operation.js';
import { allow, checked, hash } from '../catalog/catalog-policy.js';
import {
  checkBoundary,
  correlation,
  type ApprovalServices,
  type ChatCall,
  type ChatTurn,
} from './chat-approval-access.js';

function receipt(call: ChatCall): ReleasedPluginCall {
  call.assertLive();
  const {
    route,
    invokeApprovalId,
    releaseApprovalId,
    activityId,
    modelCallId,
    signal,
    assertLive,
  } = call;
  allow(
    'plugin' in route &&
      activityId &&
      invokeApprovalId &&
      releaseApprovalId &&
      call.outputHash,
  );
  return {
    scope: structuredClone({ ...route.plugin.scope, call: correlation(call) }),
    invokeApprovalId,
    releaseApprovalId,
    activityId,
    modelCallId,
    signal,
    assertLive,
    validUntil: call.owner.validUntil,
  };
}

function recorded(call: ChatCall, pair: HistoryCall, proof: PluginEnvelope) {
  const { history } = proof;
  allow(history && !history.seal && call.activityId);
  if ('plugin' in call.route) {
    const expected = releasedRecord(receipt(call), {
      ...pair,
      activityId: call.activityId,
    });
    allow(history.calls.some((record) => isDeepStrictEqual(record, expected)));
    return;
  }
  const { turn, login, reference } = call.owner;
  const { personal, selection } = call.route;
  const binding = hash([
    login.userId,
    turn.conversationId,
    turn.assistantId,
    selection.toolId,
    pair.name,
    personal,
    selection.bindingKey,
  ]);
  const stored = history.personal.calls.find(
    (item) => item.callId === call.modelCallId,
  );
  allow(
    stored &&
      stored.status === 'ok' &&
      stored.source.assistantId === turn.assistantId &&
      stored.source.id === selection.toolId &&
      stored.source.name === pair.name &&
      isDeepStrictEqual(stored.source.origin, personal) &&
      stored.source.modelId === reference.id &&
      stored.source.bindingHash === binding &&
      stored.activityHash ===
        hash([turn.assistantId, binding, pair.callId, call.activityId]) &&
      stored.pairHash ===
        hash([binding, pair.name, pair.callId, pair.args, pair.result]),
  );
}

export function deliveries(services: ApprovalServices) {
  const tickets = new Map<object, ChatCall>();
  const pending = new Map<string, ChatCall>();
  return {
    close() {
      tickets.clear();
      pending.clear();
    },
    add(call: ChatCall) {
      call.assertLive();
      if ('plugin' in call.route) {
        const ticket = Object.freeze({});
        tickets.set(ticket, call);
        return ticket;
      }
      pending.set(call.modelCallId, call);
    },
    take(ticket: object) {
      const call = tickets.get(ticket);
      tickets.delete(ticket);
      if (!call) return null;
      try {
        const release = receipt(call);
        pending.set(call.modelCallId, call);
        return release;
      } catch {
        return null;
      }
    },
    async prepare(
      owner: ChatTurn,
      reference: ModelReference,
      calls: readonly HistoryCall[],
      parent: AbortSignal,
    ) {
      owner.assertLive();
      allow(calls.length > 0 && isDeepStrictEqual(reference, owner.reference));
      const snapshot = structuredClone(calls);
      // Reserve the complete batch before yielding. A failed or abandoned send
      // cannot be retried even when the caller has retained a prior tool pair.
      const batch = snapshot.map((pair) => {
        const call = pending.get(pair.callId);
        allow(call && pair.name === mcpToolAlias(call.binding.tool.id));
        pending.delete(pair.callId);
        return call;
      });
      const deadline = AbortSignal.timeout(2000);
      const signal = AbortSignal.any([
        owner.signal,
        parent,
        deadline,
        ...batch.map((c) => c.signal),
      ]);
      const expires = performance.now() + 2000;
      await waitForOperation(signal, () =>
        Promise.all(
          batch.map(async (call, i) => {
            const pair = snapshot[i];
            const result = checked(successSchema, JSON.parse(pair.result));
            allow(JSON.stringify(result) === pair.result);
            await checkBoundary(
              services,
              call,
              'model',
              signal,
              pair.args,
              result.data,
              (proof) => recorded(call, pair, proof),
            );
          }),
        ),
      );
      let used = false;
      return () => {
        allow(!used);
        used = true;
        allow(
          !signal.aborted &&
            performance.now() < expires &&
            isDeepStrictEqual(reference, owner.reference) &&
            isDeepStrictEqual(calls, snapshot),
        );
        owner.assertLive();
        for (const call of batch) call.assertLive();
      };
    },
  };
}
