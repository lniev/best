import { randomUUID } from 'node:crypto';
import {
  mcpApprovalSchema,
  mcpDecisionSchema,
  mcpInvocationSchema,
  mcpResultSchema,
  mcpSelectionSchema,
  mcpToolListSchema,
  skillDependenciesSchema,
} from '@best/contracts';
import { examples } from './mcp.fixture.js';

const deny = () => {
  throw new Error('denied');
};

// In-memory policy model. Reference identity stands in for a verified,
// generation-bound channel. No renderer-supplied property can mint it.
export function session(transport, client) {
  const channel = Object.freeze({
    user: 1,
    origin: transport === 'stdio' ? 'desktop' : 'web',
  });
  const binding = {
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    revision: 1,
  };
  const run = { conversationId: randomUUID(), assistantId: randomUUID() };
  const list = mcpToolListSchema.parse({
    list: examples.map(({ name }) => ({
      ...binding,
      transport,
      name,
      id: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
      description: 'Reviewed fixture',
      status: 'available',
      effect: 'read',
    })),
  }).list;
  const calls = new Set();
  const pending = new Map();
  const history = [];
  const abort = new AbortController();
  function check(caller) {
    if (caller !== channel || abort.signal.aborted) deny();
  }
  function issue(callId, phase, now) {
    const approval = mcpApprovalSchema.parse({
      approvalId: randomUUID(),
      callId,
      phase,
      expiresAt: new Date(now + 1000).toISOString(),
    });
    pending.set(approval.approvalId, approval);
    return { ...approval };
  }
  function consume(caller, value, now) {
    check(caller);
    const decision = mcpDecisionSchema.parse(value);
    const item = pending.get(decision.approvalId);
    if (
      !item ||
      item.phase !== decision.phase ||
      item.callId !== decision.callId
    )
      deny();
    pending.delete(item.approvalId);
    if (now >= Date.parse(item.expiresAt) || decision.decision !== 'allow')
      deny();
  }
  return {
    channel,
    list: structuredClone(list),
    frame(index, args) {
      return {
        ...binding,
        ...run,
        callId: randomUUID(),
        toolId: list[index].id,
        arguments: args,
      };
    },
    consume,
    revoke() {
      pending.clear();
      abort.abort();
    },
    readHistory(caller) {
      check(caller);
      return structuredClone(history);
    },
    async invoke(
      caller,
      raw,
      source,
      review,
      signal = AbortSignal.timeout(2000),
    ) {
      check(caller);
      const request = mcpInvocationSchema.parse(raw);
      const { callId, toolId } = request;
      const example = examples[list.findIndex((tool) => tool.id === toolId)];
      if (
        !example ||
        calls.has(callId) ||
        Object.entries({ ...binding, ...run }).some(
          ([key, value]) => request[key] !== value,
        )
      )
        deny();
      if (source.kind === 'direct') {
        if (
          !mcpSelectionSchema.parse(source.selection).toolIds.includes(toolId)
        )
          deny();
      } else {
        const spec = skillDependenciesSchema.parse(source.dependencies);
        if (
          source.kind !== 'skill' ||
          !source.activated ||
          !source.canUse ||
          ![...spec.requires, ...spec.optional].includes(toolId)
        )
          deny();
      }
      if (!example.input.safeParse(request.arguments).success) deny();
      calls.add(callId);
      const current = AbortSignal.any([signal, abort.signal]);
      function verify() {
        check(caller);
        current.throwIfAborted();
      }
      async function approve(phase, data) {
        verify();
        const ticket = issue(callId, phase, Date.now());
        const key = ticket.approvalId;
        const { promise, reject } = Promise.withResolvers();
        const stop = () => reject(new Error('cancelled'));
        current.addEventListener('abort', stop, { once: true });
        const deadline = setTimeout(() => reject(new Error('expired')), 1000);
        try {
          const answer = await Promise.race([
            promise,
            Promise.resolve().then(() => {
              verify();
              return review(ticket, structuredClone(data));
            }),
          ]);
          verify();
          if (answer.approvalId !== key) deny();
          consume(caller, answer, Date.now());
        } finally {
          clearTimeout(deadline);
          current.removeEventListener('abort', stop);
          pending.delete(key);
        }
      }
      await approve('invoke', request);
      verify();
      const output = await client.call(example, request.arguments, current);
      verify();
      const result = mcpResultSchema.parse({ callId, output });
      await approve('release', result);
      verify();
      history.push({ toolId, status: 'ok' });
      return result;
    },
  };
}
