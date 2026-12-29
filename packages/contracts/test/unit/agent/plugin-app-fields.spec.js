import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  pluginAppFieldsSchema,
  pluginAppInputSchema,
  mcpApprovalListSchema,
  successResponseSchema,
  preparePluginAppReadSchema,
} from '@best/contracts';
import {
  app,
  at,
  closed,
  inputSchema,
  link,
  reject,
  requestId,
  roundTrip,
  viewId,
} from '../../plugin-read.fixture.js';

test('the host receives only closed input fields for the selected link', () => {
  const input = {
    at,
    viewId,
    link,
    requestId,
    inputSchema,
    expiresAt: app.expiresAt,
  };
  roundTrip(pluginAppInputSchema, input);
  for (const change of [
    { outputSchema: inputSchema },
    { input: {} },
    { sourceHash: 'x' },
    { endpoint: app.origin },
    { requestId: 'bad' },
    { expiresAt: 'forever' },
    { instanceId: 'other' },
    { link: { ...link, bindingKey: 'x' } },
  ])
    reject(pluginAppInputSchema, { ...input, ...change });
  roundTrip(pluginAppFieldsSchema, {
    type: 'object',
    additionalProperties: false,
  });
  roundTrip(
    pluginAppFieldsSchema,
    closed({
      ...inputSchema.properties,
      allDay: { type: 'boolean' },
      scale: { type: 'number', minimum: 0, maximum: 1 },
      days: {
        type: 'array',
        minItems: 1,
        maxItems: 31,
        items: closed({
          index: { type: 'integer', minimum: 1, maximum: 31 },
          part: {
            type: 'string',
            enum: ['AM', 'PM'],
            minLength: 2,
            maxLength: 2,
          },
        }),
      },
    }),
  );
});

test('rejects schema extensions, open text, invalid bounds, missing fields and credential keys', () => {
  for (const change of [
    { additionalProperties: true },
    { additionalProperties: undefined },
    { title: 'test' },
    { $ref: '#' },
    { required: ['missing'] },
    { required: ['from', 'from'] },
    { type: 'array' },
    { outputSchema: {} },
  ])
    reject(pluginAppFieldsSchema, { ...inputSchema, ...change });
  for (const field of [
    { type: 'string' },
    { type: 'string', format: 'uri' },
    { type: 'string', enum: [] },
    { type: 'string', enum: ['a', 'a'] },
    { type: 'string', enum: ['https://example.org'] },
    { type: 'string', format: 'date-time', pattern: '.*' },
    { type: 'string', enum: ['a'], minLength: 3, maxLength: 2 },
    { type: 'integer', minimum: 3, maximum: 2 },
    { type: 'array', maxItems: 257, items: { type: 'boolean' } },
    { type: 'array', minItems: 3, maxItems: 2, items: { type: 'boolean' } },
    { type: 'array' },
    { type: 'boolean', default: true },
    { anyOf: [] },
    { type: 'object' },
  ])
    reject(pluginAppFieldsSchema, closed({ choice: field }));
  for (const key of [
    'prototype',
    'constructor',
    '__proto__',
    'token',
    'password',
    'authorization',
  ])
    reject(pluginAppFieldsSchema, closed({ [key]: { type: 'boolean' } }));
});

test('bounds property count, recursion and serialized field budget before rendering', () => {
  const props = (n, value) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => ['f' + i, value]));
  const flag = { type: 'boolean' };
  roundTrip(pluginAppFieldsSchema, closed(props(64, flag)));
  reject(pluginAppFieldsSchema, closed(props(65, flag)));
  reject(pluginAppFieldsSchema, closed(props(2, closed(props(63, flag)))));
  let child = flag;
  for (let i = 0; i < 5; i++) child = { type: 'array', items: child };
  roundTrip(pluginAppFieldsSchema, closed({ days: child }));
  reject(
    pluginAppFieldsSchema,
    closed({ days: { type: 'array', items: child } }),
  );
  const cycle = closed({});
  cycle.properties.loop = cycle;
  reject(pluginAppFieldsSchema, cycle);
  const values = Array.from(
    { length: 64 },
    (_, i) => 'value' + i + 'x'.repeat(24),
  );
  reject(
    pluginAppFieldsSchema,
    closed(props(10, { type: 'string', enum: values })),
  );
});

test('keeps recursive form components distinct from legacy MCP JSON during schema export', () => {
  const output = (schema) =>
    successResponseSchema(schema)['~standard'].jsonSchema.output({
      target: 'openapi-3.0',
    });
  const old = output(mcpApprovalListSchema);
  const form = output(pluginAppInputSchema);
  const components = Object.keys(form.definitions);
  assert.ok(components.length > 0);
  assert.ok(components.every((name) => !Object.hasOwn(old.definitions, name)));
  const input = preparePluginAppReadSchema['~standard'].jsonSchema.input({
    target: 'openapi-3.0',
  });
  assert.equal(input.properties.args.type, 'object');
  assert.ok(input.required.includes('args'));
});
