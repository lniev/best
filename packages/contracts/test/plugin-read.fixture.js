import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export function roundTrip(schema, value) {
  assert.deepEqual(schema.parse(JSON.parse(JSON.stringify(value))), value);
}
export function reject(schema, value) {
  assert.equal(schema.safeParse(value).success, false);
}

export const target = { expectedVersion: 4, expectedRevisionId: randomUUID() };
export const at = { ...target, installationId: randomUUID() };
export const ref = 'listEvents';
export const viewId = 'month';
export const declaration = {
  kind: 'remote-read',
  version: 1,
  mcp: [{ id: 'calendar', label: '本人日历', transport: 'remote' }],
  tools: [{ id: ref, binding: 'calendar', name: ref }],
  chatTools: [ref],
};
export const toolId = 'mcp.t00000000000040008000000000000001@2';
export const newToolId = () =>
  'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
export const link = { ref, linkId: randomUUID(), toolId, revision: 7 };
export const source = {
  kind: 'plugin',
  installationId: at.installationId,
  revisionId: target.expectedRevisionId,
  linkId: link.linkId,
  ref,
};
export const binding = {
  connectionId: randomUUID(),
  serviceId: randomUUID(),
  revision: link.revision,
};
export const tool = {
  ...binding,
  id: toolId,
  name: ref,
  description: '查询日历',
  transport: 'streamable-http',
  effect: 'read',
  status: 'available',
};
export const candidate = {
  connection: {
    ...binding,
    label: '日历',
    enabled: true,
    hasCredential: true,
    transport: tool.transport,
    status: tool.status,
  },
  origin: 'https://calendar.example',
  tools: { list: [tool] },
};
export const options = {
  at,
  sidebarView: viewId,
  declaration,
  candidates: [candidate],
  links: [link],
};
export const requestId = randomUUID();
export const args = {
  from: '2026-12-24T16:00:00Z',
  until: '2026-12-25T16:00:00Z',
};
export const output = {
  events: [{ title: '合成事件甲', at: '2026-12-25T01:00:00Z' }],
};
export const closed = (properties) => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
});
const date = { type: 'string', format: 'date-time' };
export const inputSchema = closed({ from: date, until: date });
export const invocation = {
  ...binding,
  callId: randomUUID(),
  toolId,
  arguments: args,
};
export const approval = {
  ...invocation,
  source,
  phase: 'invoke',
  approvalId: randomUUID(),
  expiresAt: '2026-12-25T01:00:30Z',
  name: tool.name,
  service: candidate.connection.label,
  origin: candidate.origin,
  hasCredential: true,
};
export const turn = { conversationId: randomUUID(), assistantId: randomUUID() };
export const chat = {
  ...approval,
  ...turn,
  modelId: randomUUID(),
  modelName: '合成模型',
};
export const app = { ...approval, viewId, requestId };
