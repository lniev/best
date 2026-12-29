import { randomUUID } from 'node:crypto';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import type { AutomationSpec } from '@best/contracts';
import { compileTool, publishTool, restoreTool } from '@best/mcp-client';
import { AutomationEngine } from '../../../../../src/modules/agent/automation/engine.service.js';
import type { ModelStepInput } from '../../../../../src/modules/agent/model/model.service.js';
import { fixture, host, modern, service } from '../mcp/remote/https.fixture.js';

const owner = 7;
const schema = (key: string) => ({
  type: 'object',
  additionalProperties: false,
  required: [key],
  properties: { [key]: { type: 'number' } },
});
const definition = {
  name: 'convert',
  annotations: { readOnlyHint: true },
  inputSchema: schema('metres'),
  outputSchema: schema('centimetres'),
};
const tool = publishTool(compileTool(definition, definition.name)!);
const calls = () => server.posts.filter((p) => p.method === 'tools/call');
let server: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  server = await fixture();
});
beforeEach(() => {
  server.posts.length = 0;
  server.requests.length = 0;
  server.settings.handler = service(modern);
  server.inject();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await vi.waitFor(() => expect(server.sockets.size).toBe(0), { interval: 5 });
});
afterAll(async () => {
  await server.close();
});

function setup() {
  const controller = new AbortController();
  const context = {
    subscriptionId: randomUUID(),
    runId: randomUUID(),
    token: randomUUID(),
  };
  const key = {
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    revision: 3,
  };
  const id = 'mcp.t' + randomUUID().replaceAll('-', '') + '@1';
  const spec: AutomationSpec = {
    executor: 'cloud',
    storage: 'none',
    action: 'alert',
    name: '单位检查',
    kind: 'report',
    cycle: 'daily',
    time: '08:30',
    timezone: 'Asia/Shanghai',
    weekday: 1,
    catchUp: false,
    prompt: '比较两种距离单位。',
    mcp: { ...key, toolId: id, args: '{"metres":5}' },
  };
  const binding = {
    wireName: tool.wireName,
    definitionHash: tool.definitionHash,
    bindingKey: 'a'.repeat(64),
    protocolVersion: modern,
    tool: {
      ...key,
      id,
      status: 'available',
      transport: 'streamable-http',
      effect: 'read',
      name: 'convert',
    },
  };
  const endpoint = {
    ...key,
    ownerId: owner,
    endpoint: 'https://' + host + '/convert',
    credential: 'fixture-only-no-secret',
  };
  const job = {
    leaseUntil: new Date(Date.now() + 60_000),
    manual: false,
    spec: structuredClone(spec),
    subscription: { enabled: true, version: 1, spec: structuredClone(spec) },
  };
  const catalog = {
    resolve: vi.fn(async (): Promise<typeof binding | null> =>
      structuredClone(binding),
    ),
    definition: vi.fn(async () => restoreTool(tool)),
    remoteBinding: vi.fn(async () => ({ ...endpoint })),
  };
  const findFirst = vi.fn(async (): Promise<typeof job | null> =>
    structuredClone(job),
  );
  const db = {
    subscriptionRun: { findFirst },
    $transaction: (fn: (tx: object) => unknown) => fn({}),
  };
  const models = {
    resolveModel: async () => ({
      id: '1',
      providerId: 'deepseek',
      modelKey: 'deepseek-flash',
      maxOutputTokens: null,
    }),
  };
  const sent = vi.fn();
  const beforeSend = vi.fn();
  const model = {
    async *streamStep(step: ModelStepInput) {
      beforeSend();
      const commit = await step.beforeSend!(
        step.reference,
        step.messages,
        step.signal,
      );
      commit();
      const content = step.messages[1].content;
      if (typeof content !== 'string')
        throw new Error('Expected a JSON prompt');
      sent(JSON.parse(content));
      yield {
        type: 'text-delta',
        delta: JSON.stringify({
          title: '换算',
          summary: '测量值',
          body: '500 cm',
          alert: false,
        }),
      };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const engine = new AutomationEngine(
    db as never,
    models as never,
    model as never,
    {} as never,
    {} as never,
    catalog as never,
  );
  return {
    catalog,
    spec,
    context,
    endpoint,
    binding,
    job,
    findFirst,
    sent,
    beforeSend,
    engine,
    read: () => engine.run(owner, spec, [], controller.signal, true, context),
  };
}

it('validates saved metadata without reading, then performs one TLS read with saved arguments and no ambient identifiers', async () => {
  const { read, spec, context, endpoint, engine, sent, findFirst } = setup();
  await engine.validateSource(owner, spec);
  expect(server.requests).toHaveLength(0);
  const result = await read();
  expect(result.body).toBe('500 cm');
  expect(calls()).toHaveLength(1);
  expect(calls()[0].params.arguments).toEqual({ metres: 5 });
  expect(calls()[0].raw).not.toContain(context.runId);
  expect(findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: context.runId,
        leaseToken: context.token,
        status: 'running',
        subscriptionId: context.subscriptionId,
        subscription: expect.objectContaining({ userId: owner }),
      }),
    }),
  );
  expect(sent).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ untrustedToolData: '{"centimetres":500}' }),
  );
  const payload = JSON.stringify(sent.mock.calls);
  for (const value of [
    context.subscriptionId,
    context.runId,
    context.token,
    endpoint.endpoint,
    endpoint.credential,
    spec.mcp!.toolId,
    '"metres"',
    'arguments',
  ])
    expect(payload).not.toContain(value);
});

it('denies device, write, disabled, stale revision and foreign owner bindings before touching the endpoint', async () => {
  for (const patch of [
    { transport: 'stdio' },
    { effect: 'write' },
    { status: 'disabled' },
    { revision: 9 },
    { serviceId: randomUUID() },
  ]) {
    const { binding, spec, engine } = setup();
    Object.assign(binding.tool, patch);
    await expect(engine.validateSource(owner, spec)).rejects.toThrow();
  }
  const { endpoint, read } = setup();
  endpoint.ownerId = 999;
  await expect(read()).rejects.toThrow();
  expect(server.requests).toHaveLength(0);
});

it('rejects extra tool arguments, expired leases and parameters inconsistent with the persisted job', async () => {
  const bad = setup();
  bad.spec.mcp!.args = '{"metres":5,"extra":1}';
  await expect(bad.engine.validateSource(owner, bad.spec)).rejects.toThrow();
  const expired = setup();
  expired.job.leaseUntil = new Date(0);
  await expect(expired.read()).rejects.toThrow();
  const changed = setup();
  changed.spec.mcp!.args = '{"metres":6}';
  await expect(changed.read()).rejects.toThrow();
  expect(server.requests).toHaveLength(0);
});

it('blocks call after a grant is removed during discovery and never retries', async () => {
  const { read, catalog, sent } = setup();
  const serve = service(modern);
  server.settings.handler = (entry, res) => {
    if (entry.method === 'tools/list' && entry.params.cursor)
      catalog.resolve.mockResolvedValue(null);
    serve(entry, res);
  };
  await expect(read()).rejects.toThrow();
  expect(calls()).toHaveLength(0);
  expect(sent).not.toHaveBeenCalled();
});

it('revocation after reading but before the provider call keeps the data away from the model', async () => {
  const { read, beforeSend, job, sent } = setup();
  beforeSend.mockImplementation(() => {
    job.subscription.version++;
  });
  await expect(read()).rejects.toThrow();
  expect(calls()).toHaveLength(1);
  expect(sent).not.toHaveBeenCalled();
});
