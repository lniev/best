// Synthetic servers only. No command, address or file comes from test input.
import assert from 'node:assert/strict';
import { z } from 'zod';
import { MCP_PROTOCOL_VERSIONS } from '@best/contracts';

export const [modern, legacy] = MCP_PROTOCOL_VERSIONS;
const info = { name: 'fixture', version: '1' };
export const metadata = {
  'io.modelcontextprotocol/protocolVersion': modern,
  'io.modelcontextprotocol/clientInfo': {
    name: 'best',
    version: '1',
  },
  'io.modelcontextprotocol/clientCapabilities': {},
};

export const examples = [
  {
    name: 'clock',
    input: z.strictObject({}),
    output: z.strictObject({ utc: z.iso.datetime() }),
    run: () => ({ utc: new Date(0).toISOString() }),
  },
  {
    name: 'convert',
    input: z.strictObject({ metres: z.number().min(0).max(1000) }),
    output: z.strictObject({ centimetres: z.number().min(0).max(100000) }),
    run: ({ metres }) => ({ centimetres: metres * 100 }),
  },
];
export const definitions = examples.map(({ name, input, output }) => ({
  name,
  annotations: { readOnlyHint: true },
  inputSchema: z.toJSONSchema(input),
  outputSchema: z.toJSONSchema(output),
}));

export function syntheticService(version, fault) {
  const current = version === modern;
  let ready = false;
  let initialized = false;
  const cached = current ? { ttlMs: 0, cacheScope: 'private' } : {};
  const capabilities = fault === 'no-tools' ? {} : { tools: {} };
  const cancelled = new Set();
  return async (request) => {
    const { id, method, params } = request;
    assert.equal(request.jsonrpc, '2.0');
    if (method === 'notifications/cancelled') {
      assert.equal(id, undefined);
      cancelled.add(params.requestId);
      return;
    }
    if (method === 'notifications/initialized') {
      assert.ok(initialized && !current && !ready && id === undefined);
      ready = true;
      return;
    }
    assert.ok(Number.isSafeInteger(id));
    if (!current && method === 'server/discover') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'initialize first' },
      };
    }
    if (current) assert.deepEqual(params._meta, metadata);
    const respond = (result) => ({
      jsonrpc: '2.0',
      id: fault === 'wrong-id' ? id + 1 : id,
      result: current
        ? {
            resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': info },
            ...result,
          }
        : result,
    });
    if (method === 'server/discover') {
      assert.ok(current && !ready);
      ready = true;
      return respond({
        ...cached,
        supportedVersions: fault === 'version' ? [] : [version],
        capabilities,
      });
    }
    if (method === 'initialize') {
      assert.ok(!current && !initialized);
      assert.equal(params.protocolVersion, legacy);
      assert.deepEqual(params.capabilities, {});
      initialized = true;
      return respond({
        protocolVersion: fault === 'version' ? 'unsupported' : version,
        capabilities,
        serverInfo: info,
      });
    }
    assert.ok(ready);
    if (method === 'tools/list') {
      if (params.cursor === undefined)
        return respond({
          ...cached,
          tools: [definitions[0]],
          nextCursor: 'second',
        });
      assert.equal(params.cursor, 'second');
      const tool = structuredClone(definitions[fault === 'duplicate' ? 0 : 1]);
      if (fault === 'changed')
        tool.inputSchema.properties.metres['x-mcp-header'] = 'extra';
      return respond({
        ...cached,
        tools: [tool],
        ...(fault === 'cycle' ? { nextCursor: 'second' } : {}),
      });
    }
    assert.equal(method, 'tools/call');
    const example = examples.find((tool) => tool.name === params.name);
    const data = example.run(example.input.parse(params.arguments));
    if (fault === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (cancelled.has(id)) return;
    }
    if (fault === 'interactive')
      return respond({ resultType: 'input_required', inputRequests: {} });
    if (fault === 'error')
      return respond({
        isError: true,
        content: [{ type: 'text', text: 'PRIVATE_FIXTURE' }],
      });
    return respond({
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent:
        fault === 'output' ? { ...data, extra: 'PRIVATE_FIXTURE' } : data,
    });
  };
}
