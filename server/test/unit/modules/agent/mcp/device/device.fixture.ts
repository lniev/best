import { compileTool, describeTool, publishTool } from '@best/mcp-client';
import { randomUUID } from 'node:crypto';
import type { McpConnection, McpTool } from '@best/contracts';
import type { DeviceBinding } from '../../../../../../src/modules/agent/mcp/catalog/index.js';
import {
  DeviceHub,
  type DeviceCatalog,
  type DeviceTrust,
} from '../../../../../../src/modules/agent/mcp/device/index.js';

export function fixture(endpoint: string) {
  const login = { userId: 7, sessionId: randomUUID() };
  const state = {
    active: true,
    device: null as DeviceBinding | null,
    bindingKey: 'b'.repeat(64),
    published: 0,
    rotations: 0,
    enabled: false,
    profileHash: '',
    revision: 0,
  };
  const toolId = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
  const common = {
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    transport: 'stdio' as const,
  };
  const connection: McpConnection = {
    ...common,
    revision: 1,
    label: 'Local',
    enabled: true,
    status: 'available',
    hasCredential: false,
  };
  const discovered = compileTool(
    {
      name: 'convert',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: { m: { type: 'number' } },
        required: ['m'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: { cm: { type: 'number' } },
        required: ['cm'],
        additionalProperties: false,
      },
    },
    'convert',
  );
  if (!discovered) throw new Error('Invalid fixture');
  const item = publishTool(discovered);
  const tool: McpTool = {
    ...common,
    id: toolId,
    revision: 2,
    status: 'disabled',
    ...describeTool(item),
    effect: 'read',
  };
  const protocolVersion = '2025-11-25';
  const pin = {
    wireName: 'convert',
    definitionHash: item.definitionHash,
  };
  const trust: DeviceTrust = {
    authenticate: async (credential) =>
      credential === 't'.repeat(43) ? login : null,
    active: async (account) =>
      state.active &&
      account.userId === login.userId &&
      account.sessionId === login.sessionId,
    lookup: async (userId, id) =>
      userId === login.userId && id === state.device?.deviceId
        ? state.device
        : null,
    profile: async (owner, hash) =>
      state.device &&
      owner.device?.generation === state.device.generation &&
      hash === state.profileHash
        ? {
            connectionId: common.connectionId,
            expectedRevision: state.revision,
          }
        : null,
  };
  const catalog: DeviceCatalog = {
    bindDevice: async (userId, deviceId, keyHash) => {
      if (userId !== login.userId || state.device) throw new Error();
      return (state.device = { deviceId, generation: 1, keyHash });
    },
    rotateDevice: async (userId, device) => {
      if (
        userId !== login.userId ||
        state.device?.generation !== device.generation
      )
        throw new Error();
      state.rotations++;
      state.enabled = false;
      return (state.device = { ...device, generation: device.generation + 1 });
    },
    unbindDevice: async (userId, device) => {
      if (userId !== login.userId || device.deviceId !== state.device?.deviceId)
        throw new Error();
      state.device = null;
    },
    createLocal: async (_owner, _label, hash) => {
      state.profileHash = hash;
      state.revision = 1;
      return { ...connection };
    },
    publish: async (owner, at, data) => {
      if (
        owner.device?.generation !== state.device?.generation ||
        data.tools.length !== 1 ||
        data.tools[0].wireName !== pin.wireName ||
        data.tools[0].definitionHash !== pin.definitionHash ||
        at.expectedRevision !== 1
      )
        throw new Error();
      state.published++;
      state.revision = 2;
      return {
        connection: { ...connection, revision: 2 },
        tools: { list: [{ ...tool }] },
        protocolVersion,
      };
    },
    setToolEnabled: async (owner, at, key, enable) => {
      if (
        owner.userId !== login.userId ||
        at.expectedRevision !== 2 ||
        key !== toolId ||
        !enable
      )
        throw new Error();
      state.enabled = true;
      state.revision = 3;
      return { ...connection, revision: 3 };
    },
    resolve: async (owner, id) =>
      state.enabled &&
      id === toolId &&
      owner.device?.generation === state.device?.generation
        ? {
            protocolVersion,
            ...pin,
            tool: { ...tool, status: 'available', revision: 3 },
            bindingKey: state.bindingKey,
          }
        : null,
  };
  const hub = new DeviceHub(endpoint, catalog, trust);
  const clientMessageId = randomUUID();
  const message = {
    conversationId: randomUUID(),
    clientMessageId,
    body: Buffer.from(JSON.stringify({ clientMessageId, content: 'convert' })),
    destination: 'Example model',
  };
  const request = {
    connectionId: common.connectionId,
    serviceId: common.serviceId,
    revision: 3,
    toolId,
    conversationId: message.conversationId,
    assistantId: randomUUID(),
    callId: randomUUID(),
    arguments: { m: 1.25 },
  };
  const publication = {
    profileHash: 'c'.repeat(64),
    tools: [item],
    protocolVersion,
    unsupported: [],
  };
  return {
    hub,
    state,
    login,
    toolId,
    publication,
    message,
    request,
    catalog,
    trust,
  };
}
