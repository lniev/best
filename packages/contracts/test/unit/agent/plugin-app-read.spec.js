import { test } from 'node:test';
import {
  describePluginAppReadSchema,
  preparePluginAppReadSchema,
  pluginAppInvocationSchema,
  pluginAppApprovalSchema,
  decidePluginAppReadSchema,
  pluginAppResultSchema,
  mcpApprovalPreviewV2Schema,
  mcpInvocationSchema,
  mcpDecisionSchema,
  mcpResultSchema,
} from '@best/contracts';
import {
  app,
  approval,
  args,
  at,
  chat,
  inputSchema,
  invocation,
  link,
  output,
  reject,
  requestId,
  roundTrip,
  source,
  target,
  turn,
  viewId,
} from '../../plugin-read.fixture.js';

const describe = { ...target, viewId, link };
const prepare = { requestId, args };
const { callId, approvalId, phase } = approval;
const decide = { requestId, callId, approvalId, phase, decision: 'allow' };
const result = { requestId, callId, output };

test('uses a trusted single-use context locator, never a supplied page, destination or proof', () => {
  roundTrip(describePluginAppReadSchema, describe);
  roundTrip(preparePluginAppReadSchema, prepare);
  for (const change of [
    { instanceId: requestId },
    { userId: 42 },
    { installationId: at.installationId },
    { source },
    { proof: {} },
    { inputSchema },
    { service: approval.service },
    { modelId: chat.modelId },
    { connectionId: approval.connectionId },
    { origin: approval.origin },
  ]) {
    reject(describePluginAppReadSchema, { ...describe, ...change });
    reject(preparePluginAppReadSchema, { ...prepare, ...change });
  }
  for (const change of [
    { link },
    { viewId },
    { output },
    { callId },
    { approvalId },
    { ...target },
  ])
    reject(preparePluginAppReadSchema, { ...prepare, ...change });
});

test('strictly separates a turnless remote call, a chat invocation and an invoke-only host preview', () => {
  const internal = { ...invocation, kind: 'app' };
  roundTrip(pluginAppInvocationSchema, internal);
  reject(mcpInvocationSchema, internal);
  reject(pluginAppInvocationSchema, invocation);
  reject(pluginAppInvocationSchema, { ...internal, ...turn });
  roundTrip(mcpInvocationSchema, { ...invocation, ...turn });
  roundTrip(pluginAppApprovalSchema, app);
  reject(pluginAppApprovalSchema, chat);
  reject(mcpApprovalPreviewV2Schema, app);
  for (const change of [
    { requestId: callId },
    { approvalId: requestId },
    { approvalId: callId },
    { phase: 'release' },
    { output },
    { ...turn },
    { modelName: 'demo' },
    { source: { kind: 'direct' } },
    { source: { ...source, skill: {} } },
    { origin: app.origin + '/path' },
    { credential: 'x' },
    { approved: true },
  ])
    reject(pluginAppApprovalSchema, { ...app, ...change });
});

test('an app decision cannot change a target or arguments, grant release or enter chat', () => {
  roundTrip(decidePluginAppReadSchema, decide);
  roundTrip(decidePluginAppReadSchema, { ...decide, decision: 'deny' });
  reject(mcpDecisionSchema, decide);
  for (const change of [
    { requestId: undefined },
    { phase: 'release' },
    { decision: 'always' },
    { requestId: approvalId },
    { callId: approvalId },
    { callId: requestId },
    { args },
    { arguments: args },
    { output },
    { source },
    { link },
  ])
    reject(decidePluginAppReadSchema, { ...decide, ...change });
  roundTrip(pluginAppResultSchema, result);
  roundTrip(pluginAppResultSchema.nullable(), null);
  reject(mcpResultSchema, result);
  for (const change of [
    { requestId: callId },
    { source },
    { approvalId },
    { modelId: chat.modelId },
    { reason: 'denied' },
    { viewId },
  ])
    reject(pluginAppResultSchema, { ...result, ...change });
});

test('keeps the original restricted JSON budgets and blocks credential reflection', () => {
  for (const bad of [
    [],
    { q: '字'.repeat(1366) },
    { nested: { cookie: 'x' } },
    { nested: { access_token: 'x' } },
    { value: 'Bearer synthetic-only' },
  ]) {
    reject(preparePluginAppReadSchema, { requestId, args: bad });
    reject(pluginAppApprovalSchema, { ...app, arguments: bad });
    reject(pluginAppInvocationSchema, {
      ...invocation,
      kind: 'app',
      arguments: bad,
    });
  }
  for (const bad of [
    { q: 'x'.repeat(8192) },
    { nested: [{ authorization: 'x' }] },
    { privateKey: 'x' },
  ])
    reject(pluginAppResultSchema, { ...result, output: bad });
});
