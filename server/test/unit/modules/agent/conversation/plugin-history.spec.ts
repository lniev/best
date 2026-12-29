import { randomUUID } from 'node:crypto';
import { mcpToolAlias } from '@best/contracts';
import { hash } from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import {
  pluginPair,
  releasedRecord,
  snapshotSeal,
  verifyRelease,
  type ReleasedPluginCall,
  type HistoryServices,
} from '../../../../../src/modules/agent/conversation/plugin-history.js';
import { PluginReadRegistry } from '../../../../../src/modules/agent/plugin/plugin-read-registry.js';
import { generationWriter } from '../../../../../src/modules/agent/conversation/generation.js';
import type { Tx } from '../../../../../src/modules/agent/plugin/plugin-repository.js';

function fixture() {
  const login = { userId: 2, sessionId: randomUUID() };
  const turn = { conversationId: randomUUID(), assistantId: randomUUID() };
  const reference = {
    id: randomUUID(),
    providerId: 'fixture',
    modelKey: 'private',
    maxOutputTokens: null,
  };
  const at = {
    source: 'directory' as const,
    installationId: randomUUID(),
    revisionId: randomUUID(),
    userId: 2,
    version: 3,
    pluginId: 'calendar',
    packageDigest: 'a'.repeat(64),
  };
  const pin = {
    at,
    ref: 'days',
    linkId: randomUUID(),
    toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    revision: 2,
    bindingRef: 'calendar',
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    bindingKey: 'b'.repeat(64),
    definitionHash: 'c'.repeat(64),
  };
  const args = { day: 5 },
    output = { day: 8 };
  const scopeCall = {
    callId: randomUUID(),
    argumentsHash: hash([args]),
    outputHash: hash([output]),
  };
  const stop = new AbortController();
  const session = {
    ...login,
    signal: stop.signal,
    domains: [],
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
  };
  const receipt: ReleasedPluginCall = {
    scope: {
      login,
      pin,
      call: scopeCall,
      use: { kind: 'chat', turn, reference },
      origin: {
        kind: 'plugin',
        installationId: at.installationId,
        revisionId: at.revisionId,
        linkId: pin.linkId,
        ref: pin.ref,
      },
    },
    modelCallId: 'graph-1',
    activityId: randomUUID(),
    invokeApprovalId: randomUUID(),
    releaseApprovalId: randomUUID(),
    validUntil: Date.now() + 5000,
    signal: stop.signal,
    assertLive: vi.fn(),
  };
  const call = {
    name: mcpToolAlias(pin.toolId),
    activityId: receipt.activityId,
    callId: receipt.modelCallId,
    args,
    result: JSON.stringify({ ok: true, data: output }),
  };
  return { receipt, call, turn, reference, scopeCall, session, stop, pin };
}
describe('released plugin call and projection', () => {
  it('stores only associations and hashes and keeps model and MCP IDs separate', () => {
    const { receipt, call, scopeCall, pin } = fixture();
    const proof = releasedRecord(receipt, call);
    expect(proof.callId).toBe(scopeCall.callId);
    expect(proof.modelCallId).toBe(call.callId);
    expect(proof.pairHash).toBe(pluginPair(call, proof));
    for (const field of [
      receipt.activityId,
      receipt.releaseApprovalId,
      receipt.invokeApprovalId,
      pin.bindingKey,
      '"day"',
    ])
      expect(JSON.stringify(proof)).not.toContain(field);
  });
  it('binds the precise model pair and actual activity', () => {
    const { receipt, call } = fixture();
    const proof = releasedRecord(receipt, call);
    for (const patch of [
      { name: 'other' },
      { callId: randomUUID() },
      { args: { day: 7 } },
      { result: '{"ok":true,"data":{"day":42}}' },
    ]) {
      expect(() => releasedRecord(receipt, { ...call, ...patch })).toThrow();
      expect(pluginPair({ ...call, ...patch }, proof)).not.toEqual(
        proof.pairHash,
      );
    }
    expect(() =>
      releasedRecord(receipt, { ...call, activityId: randomUUID() }),
    ).toThrow();
  });
  it('denies app or history evidence, missing output, colliding approvals and malformed results', () => {
    const { receipt, call, scopeCall, turn } = fixture();
    for (const patch of [
      { releaseApprovalId: receipt.invokeApprovalId },
      { invokeApprovalId: scopeCall.callId },
      { releaseApprovalId: receipt.activityId },
    ])
      expect(() => releasedRecord({ ...receipt, ...patch }, call)).toThrow();
    receipt.scope.call = { ...scopeCall };
    delete receipt.scope.call.outputHash;
    expect(() => releasedRecord(receipt, call)).toThrow();
    receipt.scope.call = scopeCall;
    receipt.scope.use = {
      kind: 'history',
      turn,
      destination: { kind: 'display' },
    };
    expect(() => releasedRecord(receipt, call)).toThrow();
    receipt.scope.use = {
      kind: 'app',
      instanceId: 'a',
      requestId: 'b',
      viewId: 'c',
    };
    expect(() => releasedRecord(receipt, call)).toThrow();
    for (const result of [
      'invalid',
      '{"ok":false}',
      '{"ok":true,"data":{},"private":1}',
    ]) {
      const f = fixture();
      expect(() => releasedRecord(f.receipt, { ...f.call, result })).toThrow();
    }
  });
  it('fails before lookup on wrong login, model, turn, expiry or cancellation', async () => {
    const { session, receipt, stop, turn, reference } = fixture();
    const prepare = vi.fn();
    const deps = { bindings: { prepare } } as unknown as HistoryServices;
    const verify = (r = receipt, t = turn, ref = reference, s = session) =>
      verifyRelease(deps, s, { turn: t, reference: ref }, r, stop.signal);
    await expect(
      verify(receipt, turn, reference, { ...session, sessionId: randomUUID() }),
    ).rejects.toThrow();
    await expect(
      verify(receipt, turn, { ...reference, modelKey: 'changed' }),
    ).rejects.toThrow();
    await expect(
      verify(receipt, { ...turn, assistantId: randomUUID() }),
    ).rejects.toThrow();
    await expect(verify({ ...receipt, validUntil: 0 })).rejects.toThrow();
    stop.abort();
    await expect(verify()).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
  });
  it('registers before async revalidation and removes registrations on inspection failure', async () => {
    const { session, receipt, stop, turn, reference } = fixture();
    const registry = new PluginReadRegistry();
    const register = vi.spyOn(registry, 'register');
    const prepare = vi.fn(async () => {
      throw new Error('unavailable');
    });
    await expect(
      verifyRelease(
        { registry, bindings: { prepare } } as unknown as HistoryServices,
        session,
        { turn, reference },
        receipt,
        stop.signal,
      ),
    ).rejects.toThrow('unavailable');
    expect(register).toHaveBeenCalledBefore(prepare);
    expect(() => register.mock.results[0].value.assertLive()).toThrow();
  });
  it('seals the user, question, answer and activity snapshot together', () => {
    const { turn } = fixture();
    const base = snapshotSeal(2, turn, 'q', 'a', []);
    expect(snapshotSeal(3, turn, 'q', 'a', [])).not.toEqual(base);
    expect(
      snapshotSeal(2, { ...turn, conversationId: randomUUID() }, 'q', 'a', []),
    ).not.toEqual(base);
    expect(snapshotSeal(2, turn, 'q2', 'a', [])).not.toEqual(base);
    expect(snapshotSeal(2, turn, 'q', 'a2', [])).not.toEqual(base);
    expect(
      snapshotSeal(2, turn, 'q', 'a', [
        {
          offset: 0,
          part: {
            type: 'data-activity',
            id: randomUUID(),
            data: {
              kind: 'reasoning-summary',
              summary: 'note',
              status: 'completed',
            },
          },
        },
      ]),
    ).not.toEqual(base);
  });
  it('binds the exact sealed marker in the conditional completion update', async () => {
    const { turn } = fixture();
    const write = vi.fn().mockResolvedValue(1);
    const marker = 'a'.repeat(64);
    const seal = vi.fn().mockResolvedValue(marker);
    const writer = generationWriter(
      { $executeRaw: write } as unknown as Tx,
      2,
      turn.assistantId,
      undefined,
      { protected: () => true, seal },
    );
    expect(await writer.finish('completed', 'done')).toBe(true);
    expect(seal).toHaveBeenCalledWith('done', []);
    expect(write.mock.calls[0].at(-1)).toMatchObject({
      values: [marker],
      strings: ['AND m.mcp_history_hash=', ''],
    });
  });
  it('never publishes completion after a failed seal, but allows a failure finalizer', async () => {
    const { turn } = fixture();
    const write = vi.fn().mockResolvedValue(1);
    const seal = vi.fn().mockRejectedValue(new Error('stale'));
    const writer = generationWriter(
      { $executeRaw: write } as unknown as Tx,
      2,
      turn.assistantId,
      undefined,
      { protected: () => true, seal },
    );
    await expect(writer.finish('completed', 'result')).rejects.toThrow('stale');
    expect(write).not.toHaveBeenCalled();
    expect(await writer.finish('failed', '')).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
