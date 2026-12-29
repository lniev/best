import { randomUUID } from 'node:crypto';
import { ErrorCode, type PluginAppResult } from '@best/contracts';
import { ServiceUnavailableException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { BusinessException } from '../../../../../src/common/exceptions/business.exception.js';
import { McpCatalogError } from '../../../../../src/modules/agent/mcp/catalog/catalog-policy.js';
import type { PluginAppGateway } from '../../../../../src/modules/agent/plugin/plugin-app-gateway.js';
import type { PluginAppChannel } from '../../../../../src/modules/agent/plugin/plugin-app-channel.js';
import { PluginAppReadController } from '../../../../../src/modules/agent/plugin/plugin-app-read.controller.js';
import type {
  AppReadRequest,
  PluginAppReadService,
} from '../../../../../src/modules/agent/plugin/plugin-app-read.service.js';

function fixture() {
  const session = {
    userId: 3,
    sessionId: randomUUID(),
    domains: [],
    signal: new AbortController().signal,
    assertLive: vi.fn(),
    assertCurrent: vi.fn(),
  };
  const params = { installationId: randomUUID() };
  const request = {} as Request;
  const json = vi.fn();
  const response = {
    locals: { requestId: 'trace' },
    status: vi.fn().mockReturnThis(),
    json,
    headersSent: false,
    destroyed: false,
  };
  const http = response as unknown as Response;
  const input = { ...params, session, proof: {} };
  const view = {},
    pin = {};
  const finish = vi.fn(),
    assertLive = vi.fn(),
    watchDisplay = vi.fn();
  const begin = vi.fn(() => ({
    input,
    view,
    assertLive,
    watchDisplay,
    finish,
  }));
  const decision = {
    phase: 'invoke' as const,
    approvalId: randomUUID(),
    requestId: randomUUID(),
    callId: randomUUID(),
    decision: 'deny' as const,
  };
  const body = {
    expectedVersion: 1,
    expectedRevisionId: randomUUID(),
    viewId: 'month',
    link: {
      linkId: randomUUID(),
      ref: 'events',
      revision: 2,
      toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    },
  };
  const form = {
    at: {
      ...params,
      expectedRevisionId: body.expectedRevisionId,
      expectedVersion: 1,
    },
    viewId: 'month',
    requestId: decision.requestId,
    link: body.link,
    expiresAt: new Date(Date.now() + 30000).toISOString(),
    inputSchema: { type: 'object', additionalProperties: false },
  };
  const describePluginAppRead = vi.fn().mockResolvedValue(form);
  const assertPending = vi.fn(() => pin);
  const decidePluginAppRead = vi.fn(
    async (
      _req: AppReadRequest,
      _body: typeof decision,
      send: (value: PluginAppResult | null) => void,
    ) => {
      send(null);
    },
  );
  const controller = new PluginAppReadController(
    { confirm: vi.fn() } as unknown as PluginAppGateway,
    { begin } as unknown as PluginAppChannel,
    {
      describePluginAppRead,
      assertPending,
      decidePluginAppRead,
    } as unknown as PluginAppReadService,
  );
  const describe = () =>
    controller.describePluginAppRead(session, params, body, request, http);
  const decide = () =>
    controller.decidePluginAppRead(session, params, decision, request, http);
  return {
    session,
    params,
    request,
    response,
    json,
    input,
    view,
    pin,
    form,
    body,
    finish,
    assertLive,
    watchDisplay,
    begin,
    assertPending,
    describe,
    decide,
    decidePluginAppRead,
    describePluginAppRead,
  };
}

describe('app HTTP delivery', () => {
  it('synchronously rechecks the current form and display pin before sending the standard envelope', async () => {
    const f = fixture();
    await f.describe();
    expect(f.begin).toHaveBeenCalledExactlyOnceWith(f.request, f.session, {
      ...f.params,
      kind: 'input',
      body: f.body,
    });
    expect(f.describePluginAppRead).toHaveBeenCalledWith(f.input, f.body);
    expect(f.assertPending).toHaveBeenCalledWith(f.view, f.form.requestId);
    expect(f.watchDisplay).toHaveBeenCalledWith(f.pin);
    expect(f.assertPending).toHaveBeenCalledBefore(f.watchDisplay);
    expect(f.watchDisplay).toHaveBeenCalledBefore(f.assertLive);
    expect(f.assertLive).toHaveBeenCalledBefore(f.json);
    expect(f.json).toHaveBeenCalledExactlyOnceWith({
      requestId: 'trace',
      code: 0,
      message: 'success',
      data: f.form,
    });
    expect(f.json).toHaveBeenCalledBefore(f.finish);
  });
  it('commits a refusal as null inside the original delivery callback', async () => {
    const f = fixture();
    await f.decide();
    expect(f.json).toHaveBeenCalledExactlyOnceWith({
      code: 0,
      message: 'success',
      requestId: 'trace',
      data: null,
    });
    expect(f.finish).toHaveBeenCalledOnce();
  });
  it.each(['pending', 'channel', 'invalid'])(
    'rejects a late or malformed %s reply before delivery',
    async (key) => {
      const f = fixture();
      const revoke = () => {
        throw new BusinessException(ErrorCode.FORBIDDEN);
      };
      if (key === 'pending') f.assertPending.mockImplementationOnce(revoke);
      if (key === 'channel') f.assertLive.mockImplementationOnce(revoke);
      if (key === 'invalid')
        f.describePluginAppRead.mockResolvedValueOnce({
          ...f.form,
          instanceId: 'forged',
        });
      await expect(f.describe()).rejects.toThrow();
      expect(f.json).not.toHaveBeenCalled();
      expect(f.finish).toHaveBeenCalledOnce();
    },
  );
  it('blocks a deferred second send after completion or transport close', async () => {
    const f = fixture();
    f.decidePluginAppRead.mockImplementationOnce(
      async (_req, _decision, send) => {
        send(null);
        f.response.headersSent = true;
        send(null);
      },
    );
    await f.decide();
    expect(f.json).toHaveBeenCalledOnce();
    expect(f.finish).toHaveBeenCalledOnce();
  });
  it.each(['invalid', 'denied', 'cancelled', 'unavailable'] as const)(
    'maps %s without a raw fallback response',
    async (reason) => {
      const f = fixture();
      f.decidePluginAppRead.mockRejectedValueOnce(new McpCatalogError(reason));
      const expected =
        reason === 'unavailable'
          ? new ServiceUnavailableException()
          : new BusinessException(
              reason === 'invalid'
                ? ErrorCode.INVALID_PARAMS
                : ErrorCode.FORBIDDEN,
            );
      await expect(f.decide()).rejects.toThrow(expected);
      expect(f.json).not.toHaveBeenCalled();
      expect(f.finish).toHaveBeenCalledOnce();
    },
  );
});
