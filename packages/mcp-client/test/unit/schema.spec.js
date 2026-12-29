import { test } from 'node:test';
import { z } from 'zod';
import assert from 'node:assert/strict';
import { createMcpClient } from '@best/mcp-client';
import { modern } from '../service.fixture.js';
import { memory } from '../transport.fixture.js';

const signal = new AbortController().signal;

test('unsupported keywords, headers and unstructured outputs isolate only the affected tool', async () => {
  for (const edit of [
    (tool) => {
      delete tool.outputSchema;
    },
    (tool) => {
      tool.execution = { taskSupport: 'required' };
    },
    (tool) => {
      tool.inputSchema.properties.arg = { type: 'string', pattern: '(a+)+$' };
    },
    (tool) => {
      tool.inputSchema.properties.arg = {
        type: 'string',
        'x-mcp-header': 'custom',
      };
    },
    (tool) => {
      tool.inputSchema.properties.arg = { type: 'integer', default: 1 };
    },
    (tool) => {
      tool.inputSchema.properties.arg = { $ref: 'https://example.invalid/ref' };
    },
    (tool) => {
      tool.inputSchema.properties.arg = {
        type: 'array',
        maxItems: 10000,
        items: { type: 'string' },
      };
    },
    (tool) => {
      tool.inputSchema.properties.arg = { type: 'string', enum: [] };
    },
    (tool) => {
      tool.inputSchema.additionalProperties = true;
    },
    (tool) => {
      tool.inputSchema.required = ['unknown'];
    },
    (tool) => {
      tool.inputSchema.oneOf = [];
    },
    (tool) => {
      tool.inputSchema.properties.arg = { type: 'array', items: {} };
    },
    (tool) => {
      tool.outputSchema.$schema = 'https://example.invalid/schema';
    },
  ]) {
    const wire = memory(modern, '', (_msg, response) => {
      const copy = structuredClone(response);
      const tool = copy.result.tools?.[0];
      if (tool?.name === 'clock') edit(tool);
      return copy;
    });
    const client = createMcpClient(wire);
    const snapshot = await client.discover(signal);
    assert.deepEqual(snapshot.unsupported, ['clock']);
    assert.deepEqual(
      snapshot.tools.map((t) => t.wireName),
      ['convert'],
    );
    await client.close();
  }
});

test('closed nested object, scalar constraints and arrays validate without coercion or untrusted descriptions', async () => {
  const wire = memory(modern, '', (_msg, response) => {
    const copy = structuredClone(response);
    const tool = copy.result.tools?.[0];
    if (tool?.name === 'clock')
      tool.inputSchema = {
        type: 'object',
        required: ['items'],
        properties: {
          items: {
            type: 'array',
            minItems: 1,
            maxItems: 2,
            items: {
              type: 'object',
              properties: {
                enabled: { type: 'boolean' },
                n: { type: 'integer', minimum: 0, maximum: 2 },
                unit: {
                  type: 'string',
                  enum: ['m', 'cm'],
                  minLength: 1,
                  maxLength: 2,
                  description: 'PRIVATE',
                },
              },
              required: ['enabled', 'n', 'unit'],
            },
          },
        },
      };
    return copy;
  });
  const client = createMcpClient(wire);
  const {
    tools: [tool],
  } = await client.discover(signal);
  const good = { enabled: true, n: 1, unit: 'cm' };
  assert.deepEqual(tool.input.parse({ items: [good] }), { items: [good] });
  for (const change of [
    { enabled: 1 },
    { n: 1.2 },
    { n: -1 },
    { n: '1' },
    { unit: 'mm' },
    { extra: true },
  ]) {
    assert.equal(
      tool.input.safeParse({ items: [{ ...good, ...change }] }).success,
      false,
    );
  }
  for (const items of [[], [good, good, good]])
    assert.equal(tool.input.safeParse({ items }).success, false);
  assert.equal(JSON.stringify(tool.input).includes('PRIVATE'), false);
  const exposed = z.toJSONSchema(tool.input);
  assert.deepEqual(exposed.properties.items.items.properties.unit.enum, [
    'm',
    'cm',
  ]);
  assert.equal(JSON.stringify(exposed).includes('PRIVATE'), false);
  assert.match(tool.definitionHash, /^[a-f0-9]{64}$/);
  assert.ok(Object.isFrozen(tool));
  await client.close();
});
