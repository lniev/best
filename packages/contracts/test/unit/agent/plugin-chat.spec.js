import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  chatMessageSchema,
  mcpApprovalListSchema,
  mcpApprovalListV2Schema,
  mcpApprovalPreviewSchema,
  mcpApprovalPreviewV2Schema,
  mcpDecisionSchema,
  pluginChatApprovalSchema,
  pluginSelectionSchema,
  sendMessageSchema,
  sendPluginMessageSchema,
} from '@best/contracts';
import {
  at,
  chat,
  link,
  newToolId,
  output,
  reject,
  roundTrip,
  source,
  toolId,
  turn,
} from '../../plugin-read.fixture.js';

const content = { clientMessageId: randomUUID(), content: '明天有哪些安排？' };
const retry = { clientMessageId: randomUUID(), retryOf: turn.assistantId };
const pluginSelection = { ...at, tools: [link] };
const selected = { ...content, pluginSelection };
const skill = { skillId: randomUUID(), skillVersion: 2 };
const release = { ...chat, phase: 'release', approvalId: randomUUID(), output };
const personal = (n) => ({ toolIds: Array.from({ length: n }, newToolId) });

test('only a fresh, explicitly selected plugin turn uses the versioned send contract', () => {
  for (const extra of [
    {},
    { mcpSelection: personal(1) },
    skill,
    { ...skill, mcpSelection: personal(2) },
  ]) {
    roundTrip(sendMessageSchema, { ...content, ...extra });
    roundTrip(sendPluginMessageSchema, { ...selected, ...extra });
    reject(sendMessageSchema, { ...selected, ...extra });
    reject(sendPluginMessageSchema, { ...content, ...extra });
  }
  roundTrip(sendMessageSchema, retry);
  reject(sendPluginMessageSchema, retry);
  reject(sendPluginMessageSchema, { ...retry, pluginSelection });
  for (const change of [
    { retryOf: turn.assistantId },
    { source },
    { userId: 42 },
    { proof: {} },
    { skillId: skill.skillId },
    { skillVersion: 2 },
    { pluginSelection: [pluginSelection] },
    { content: ' ' },
  ])
    reject(sendPluginMessageSchema, { ...selected, ...change });
  for (const change of [
    { skill },
    { skillLinkId: randomUUID() },
    { tools: [] },
    { source },
    { expectedVersion: 0 },
    { tools: [{ ...link, serviceId: chat.serviceId }] },
    { tools: [{ ...link, revision: 0 }] },
    { tools: [{ ...link, bindingKey: 'x' }] },
    { tools: [{ ...link, approved: true }] },
  ])
    reject(pluginSelectionSchema, { ...pluginSelection, ...change });
});

test('counts explicit personal and plugin picks together, rejecting ambiguous versions, refs and links', () => {
  const second = {
    ...link,
    linkId: randomUUID(),
    ref: 'days',
    toolId: newToolId(),
  };
  for (const other of [
    link,
    { ...second, ref: link.ref },
    { ...second, linkId: link.linkId },
    { ...second, toolId },
    { ...second, toolId: toolId.replace('@2', '@3') },
  ])
    reject(pluginSelectionSchema, { ...pluginSelection, tools: [link, other] });
  for (const id of [toolId, toolId.replace('@2', '@3')])
    reject(sendPluginMessageSchema, {
      ...selected,
      mcpSelection: { toolIds: [id] },
    });
  roundTrip(sendPluginMessageSchema, {
    ...selected,
    mcpSelection: personal(15),
  });
  reject(sendPluginMessageSchema, { ...selected, mcpSelection: personal(16) });
  const tools = Array.from({ length: 17 }, (_, i) => ({
    ...link,
    linkId: randomUUID(),
    ref: 'tool' + i,
    toolId: newToolId(),
  }));
  roundTrip(pluginSelectionSchema, { ...at, tools: tools.slice(0, 16) });
  reject(pluginSelectionSchema, { ...at, tools });
});

test('partitions live approvals by sending protocol and keeps invoke distinct from release', () => {
  const direct = {
    ...chat,
    source: { kind: 'direct' },
    callId: randomUUID(),
    approvalId: randomUUID(),
  };
  const personalSkill = {
    ...direct,
    callId: randomUUID(),
    approvalId: randomUUID(),
    source: { kind: 'skill', skill: { id: skill.skillId, version: 2 } },
  };
  const old = { list: [direct, personalSkill] };
  const current = { protocolVersion: 2, list: [chat, ...old.list] };
  roundTrip(mcpApprovalListSchema, old);
  roundTrip(mcpApprovalListV2Schema, current);
  reject(mcpApprovalListSchema, current);
  reject(mcpApprovalListV2Schema, old);
  reject(mcpApprovalListSchema, { list: [chat] });
  reject(pluginChatApprovalSchema, direct);
  for (const item of [chat, release]) {
    roundTrip(pluginChatApprovalSchema, item);
    roundTrip(mcpApprovalPreviewV2Schema, item);
    reject(mcpApprovalPreviewSchema, item);
    const { approvalId, callId, phase } = item;
    const decision = { approvalId, callId, phase, decision: 'allow' };
    roundTrip(mcpDecisionSchema, decision);
    reject(mcpDecisionSchema, { ...decision, source });
    reject(mcpDecisionSchema, { ...decision, output });
  }
  for (const change of [
    { output },
    { phase: 'release' },
    { approvalId: chat.callId },
    { source: { ...source, proof: {} } },
    { source: { ...source, skill } },
    { source: { ...source, linkId: undefined } },
    { source: { kind: 'plugin' } },
    { source: { kind: 'direct', ref: link.ref } },
    { modelId: undefined },
    { assistantId: undefined },
    { bindingKey: 'x' },
    { phase: 'release', output: { cookie: 'x' } },
  ])
    reject(mcpApprovalPreviewV2Schema, { ...chat, ...change });
  for (const list of [
    [chat, chat],
    [chat, release],
    [chat, { ...direct, approvalId: chat.approvalId }],
  ])
    reject(mcpApprovalListV2Schema, { protocolVersion: 2, list });
});

test('a redacted answer remains a display-only old message, never a pending decision or new send', () => {
  const history = {
    id: turn.assistantId,
    conversationId: turn.conversationId,
    clientMessageId: content.clientMessageId,
    role: 'assistant',
    parentId: randomUUID(),
    status: 'completed',
    content: '当前无权查看此回答',
    redacted: true,
    createdAt: chat.expiresAt,
    updatedAt: chat.expiresAt,
  };
  roundTrip(chatMessageSchema, history);
  for (const change of [
    { output },
    { source },
    { pluginSelection },
    { retryable: true },
    { content: '合成事件甲' },
  ])
    reject(chatMessageSchema, { ...history, ...change });
  for (const schema of [
    sendPluginMessageSchema,
    mcpApprovalPreviewV2Schema,
    mcpDecisionSchema,
  ])
    reject(schema, history);
});
