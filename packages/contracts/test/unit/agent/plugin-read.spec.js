import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  bindPluginReadToolSchema,
  pluginReadAtSchema,
  pluginReadCandidateSchema,
  pluginReadOptionsSchema,
  pluginReadPickSchema,
  pluginReadTargetSchema,
  unbindPluginReadToolSchema,
} from '@best/contracts';
import {
  at,
  binding,
  candidate,
  declaration,
  link,
  newToolId,
  options,
  ref,
  reject,
  roundTrip,
  source,
  target,
  tool,
  toolId,
} from '../../plugin-read.fixture.js';

const pick = {
  ref,
  connectionId: binding.connectionId,
  expectedRevision: 7,
  toolId,
  expectedLinkId: null,
};

test('keeps declarations visible without inferring eligibility, bindings or app access', () => {
  roundTrip(pluginReadOptionsSchema, { ...options, candidates: [], links: [] });
  roundTrip(pluginReadOptionsSchema, {
    ...options,
    links: [],
    sidebarView: null,
  });
  roundTrip(pluginReadOptionsSchema, options);
  for (const change of [
    { candidates: [] },
    { links: [link, link] },
    { links: [{ ...link, revision: 8 }] },
    { links: [{ ...link, toolId: newToolId() }] },
    { links: [{ ...link, ref: 'other' }] },
    { candidates: [candidate, candidate] },
    { declaration: { ...declaration, chatTools: [] } },
    { declaration: { ...declaration, skills: [] } },
    { skills: [] },
    { at: { ...at, userId: 42 } },
  ])
    reject(pluginReadOptionsSchema, { ...options, ...change });
});

test('requires coherent active remote tools and keeps hints apart from actual discovery', () => {
  const { connection } = candidate;
  for (const change of [
    { transport: 'stdio' },
    { enabled: false, status: 'disabled' },
    { status: 'disconnected' },
    { serviceId: randomUUID() },
    { connectionId: randomUUID() },
    { revision: 8 },
    { credential: 'x' },
    { endpoint: 'https://calendar.example/mcp' },
  ])
    reject(pluginReadCandidateSchema, {
      ...candidate,
      connection: { ...connection, ...change },
    });
  for (const change of [
    { status: 'disabled' },
    { transport: 'stdio' },
    { effect: 'write' },
    { definitionHash: 'x' },
    { authorization: 'x' },
    { grantHash: 'x' },
    { bindingKey: 'x' },
  ])
    reject(pluginReadCandidateSchema, {
      ...candidate,
      tools: { list: [{ ...tool, ...change }] },
    });
  for (const origin of [
    'http://calendar.example',
    'https://calendar.example/path',
    'https://user@calendar.example',
  ])
    reject(pluginReadCandidateSchema, { ...candidate, origin });
  for (const list of [
    [],
    [tool, tool],
    [{ ...tool, name: 'unrelated' }],
    [tool, { ...tool, id: newToolId() }],
  ])
    reject(pluginReadOptionsSchema, {
      ...options,
      links: [],
      candidates: [{ ...candidate, tools: { list } }],
    });
});

test('allows same-name alternatives but never a claimed slot split over two connections', () => {
  const other = { connectionId: randomUUID(), serviceId: randomUUID() };
  const extra = { ...tool, ...other, id: newToolId() };
  const second = {
    ...candidate,
    connection: { ...candidate.connection, ...other },
    tools: { list: [extra] },
  };
  roundTrip(pluginReadOptionsSchema, {
    ...options,
    candidates: [candidate, second],
  });
  const ref2 = 'days';
  const next = { ...extra, id: newToolId(), name: ref2 };
  const otherLink = {
    ...link,
    ref: ref2,
    linkId: randomUUID(),
    toolId: next.id,
  };
  const two = {
    ...options,
    declaration: {
      ...declaration,
      tools: [
        ...declaration.tools,
        { id: ref2, binding: 'calendar', name: ref2 },
      ],
      chatTools: [ref, ref2],
    },
    candidates: [candidate, { ...second, tools: { list: [next] } }],
    links: [link, otherLink],
  };
  reject(pluginReadOptionsSchema, two);
  roundTrip(pluginReadOptionsSchema, {
    ...two,
    candidates: [
      { ...candidate, tools: { list: [tool, { ...next, ...binding }] } },
    ],
  });
  reject(pluginReadOptionsSchema, {
    ...options,
    candidates: [
      candidate,
      {
        ...second,
        tools: { list: [{ ...extra, id: toolId.replace('@2', '@3') }] },
      },
    ],
  });
});

test('scopes bind, replacement and unlink to the installation route and original links', () => {
  roundTrip(pluginReadTargetSchema, target);
  roundTrip(pluginReadAtSchema, at);
  reject(pluginReadTargetSchema, at);
  roundTrip(bindPluginReadToolSchema, { ...target, pick });
  const replace = { ...pick, expectedLinkId: link.linkId };
  roundTrip(pluginReadPickSchema, replace);
  roundTrip(pluginReadPickSchema, {
    ...replace,
    expectedSlotLinkIds: [link.linkId, randomUUID()],
  });
  for (const expectedSlotLinkIds of [
    [],
    [randomUUID()],
    [link.linkId, link.linkId],
    [link.linkId, ...Array.from({ length: 64 }, () => randomUUID())],
  ])
    reject(pluginReadPickSchema, { ...replace, expectedSlotLinkIds });
  reject(pluginReadPickSchema, { ...pick, expectedSlotLinkIds: [link.linkId] });
  for (const change of [
    { userId: 42 },
    { source },
    { enabled: true },
    { expectedLinkId: undefined },
    { ref: 'calendar.events' },
    { serviceId: binding.serviceId },
    { expectedRevision: 0 },
    { toolId: 'listEvents' },
    { linkId: link.linkId },
    { wireName: ref },
    { grantHash: 'x' },
    { endpoint: candidate.origin },
    { proof: {} },
  ])
    reject(bindPluginReadToolSchema, {
      ...target,
      pick: { ...pick, ...change },
    });
  const remove = { ...target, linkId: link.linkId };
  roundTrip(unbindPluginReadToolSchema, remove);
  for (const change of [
    { ref },
    { pick },
    { userId: 42 },
    { expectedVersion: 0 },
    { operationId: randomUUID() },
    { expectedRevisionId: 'BAD' },
  ])
    reject(unbindPluginReadToolSchema, { ...remove, ...change });
});
