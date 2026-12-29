import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ToolSchema } from '@modelcontextprotocol/core';
import { z } from 'zod';
import { fail } from './errors.js';
import { compileSchema, safeIdentifier } from './schema.js';

type JsonObject = Record<string, z.core.util.JSONType>;
export type ToolDeclaration = Readonly<{
  schemaVersion: 1;
  sourceHash: string;
  inputSchema: JsonObject;
  outputSchema: JsonObject;
}>;
export type ToolPublication = Readonly<{
  wireName: string;
  definitionHash: string;
  declaration: ToolDeclaration;
}>;
export type DiscoveredTool = ToolPublication &
  Readonly<{
    input: z.ZodObject;
    output: z.ZodObject;
  }>;

const digest = /^[a-f0-9]{64}$/;
// Tracks the original compiled objects, never grants or identities. A new
// client still accepts only the exact handles from its own last discovery.
const issued = new WeakSet<DiscoveredTool>();
const maxDeclarationBytes = 16 * 1024;

// Only plain JSON crosses this boundary. Reject accessors and dropped values
// before canonicalization, including when called directly on persisted data.
function snapshot(value: unknown, limit: number): JsonObject {
  let budget = limit;
  function copy(item: unknown, depth: number): z.core.util.JSONType {
    if (depth > 24 || --budget < 0) fail();
    if (item === null || typeof item === 'boolean') return item;
    if (
      typeof item === 'number' &&
      Number.isFinite(item) &&
      !Object.is(item, -0) &&
      (!Number.isInteger(item) || Number.isSafeInteger(item))
    )
      return item;
    if (typeof item === 'string') {
      budget -= item.length;
      if (budget < 0 || /\p{Surrogate}/u.test(item)) fail();
      return item;
    }
    if (typeof item !== 'object') fail();
    const array = Array.isArray(item);
    if (
      Object.getPrototypeOf(item) !==
      (array ? Array.prototype : Object.prototype)
    )
      fail();
    const keys = Reflect.ownKeys(item);
    if (keys.length > 512) fail();
    const result: JsonObject = {};
    const items: z.core.util.JSONType[] = [];
    for (const key of keys) {
      if (array && key === 'length') continue;
      if (
        typeof key !== 'string' ||
        key.length > 128 ||
        /\p{Surrogate}/u.test(key) ||
        key === '__proto__' ||
        key === 'prototype' ||
        key === 'constructor'
      )
        fail();
      budget -= key.length;
      const desc = Object.getOwnPropertyDescriptor(item, key);
      if (!desc?.enumerable || !('value' in desc)) fail();
      const child = copy(desc.value, depth + 1);
      if (array) {
        if (key !== String(items.length)) fail();
        items.push(child);
      } else result[key] = child;
    }
    if (array && items.length !== item.length) fail();
    return array ? items : result;
  }
  const data = copy(value, 0);
  if (
    !data ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    Buffer.byteLength(JSON.stringify(data)) > limit
  )
    fail();
  return data;
}

function canonical(value: z.core.util.JSONType): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

function fingerprint(value: z.core.util.JSONType) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Only called after compileSchema validates the original keywords. Do not
// retain display text, metadata, dialect identifiers or executable patterns.
function minimize(schema: JsonObject): JsonObject {
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['title', 'description', '$schema', 'pattern'].includes(key)) continue;
    if (key === 'properties') {
      result.properties = Object.fromEntries(
        Object.entries(value as JsonObject).map(([name, field]) => [
          name,
          minimize(field as JsonObject),
        ]),
      );
    } else if (key === 'items') result.items = minimize(value as JsonObject);
    else result[key] = value;
  }
  if (schema.type === 'object') result.additionalProperties = false;
  return result;
}

function validName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value) &&
    safeIdentifier(value)
  );
}

function compileDeclaration(
  wireName: string,
  data: JsonObject,
  expected?: string,
): DiscoveredTool {
  if (
    !validName(wireName) ||
    typeof data.sourceHash !== 'string' ||
    !digest.test(data.sourceHash) ||
    data.schemaVersion !== 1 ||
    Object.keys(data).length !== 4 ||
    Buffer.byteLength(JSON.stringify(data)) > maxDeclarationBytes
  )
    fail();
  const input = compileSchema(data.inputSchema, true);
  const output = compileSchema(data.outputSchema, false);
  const declaration: ToolDeclaration = freeze({
    schemaVersion: 1,
    sourceHash: data.sourceHash,
    inputSchema: minimize(data.inputSchema as JsonObject),
    outputSchema: minimize(data.outputSchema as JsonObject),
  });
  if (!isDeepStrictEqual(data, declaration)) fail();
  const definitionHash = fingerprint({ wireName, declaration });
  if (expected !== undefined && definitionHash !== expected) fail();
  return Object.freeze({
    wireName,
    definitionHash,
    declaration,
    input,
    output,
  });
}

// The service's claim is necessary, never sufficient. The host still checks
// provenance and the user's exact enablement, invoke and release decisions.
export function compileTool(
  raw: Record<string, unknown>,
  wireName: string,
): DiscoveredTool | undefined {
  try {
    const data = snapshot(raw, 32768);
    if (
      !validName(wireName) ||
      data.name !== wireName ||
      Object.keys(data).some(
        (key) =>
          ![
            'name',
            'title',
            'description',
            'icons',
            'annotations',
            '_meta',
            'execution',
            'inputSchema',
            'outputSchema',
          ].includes(key),
      )
    )
      return;
    const parsed = ToolSchema.safeParse(data);
    if (!parsed.success) return;
    const { annotations, execution } = parsed.data;
    if (
      !isDeepStrictEqual(annotations, data.annotations) ||
      !isDeepStrictEqual(execution, data.execution) ||
      annotations?.readOnlyHint !== true ||
      annotations.destructiveHint === true ||
      annotations.openWorldHint === true ||
      execution?.taskSupport === 'required'
    )
      return;
    compileSchema(data.inputSchema, true);
    compileSchema(data.outputSchema, false);
    const tool = compileDeclaration(wireName, {
      schemaVersion: 1,
      sourceHash: fingerprint(data),
      inputSchema: minimize(data.inputSchema as JsonObject),
      outputSchema: minimize(data.outputSchema as JsonObject),
    });
    issued.add(tool);
    return tool;
  } catch {
    return;
  }
}

export function restoreTool(value: unknown): DiscoveredTool | undefined {
  try {
    const data = snapshot(value, maxDeclarationBytes + 512);
    const { wireName, definitionHash, declaration } = data;
    if (
      !validName(wireName) ||
      Object.keys(data).length !== 3 ||
      typeof definitionHash !== 'string' ||
      !digest.test(definitionHash) ||
      !declaration ||
      typeof declaration !== 'object' ||
      Array.isArray(declaration)
    )
      return;
    return compileDeclaration(wireName, declaration, definitionHash);
  } catch {
    return;
  }
}

function publication({
  wireName,
  definitionHash,
  declaration,
}: DiscoveredTool): ToolPublication {
  return Object.freeze({ wireName, definitionHash, declaration });
}

export function publishTool(tool: DiscoveredTool): ToolPublication {
  if (!issued.has(tool)) fail('invalid');
  return publication(tool);
}

export const toolPublicationSchema: z.ZodType<ToolPublication> = z
  .unknown()
  .transform((value, ctx) => {
    const restored = restoreTool(value);
    if (!restored) {
      ctx.addIssue({ code: 'custom', message: 'Invalid tool declaration' });
      return z.NEVER;
    }
    return publication(restored);
  });

export function describeTool(value: ToolPublication): {
  name: string;
  description: string;
} {
  const tool = restoreTool(value);
  if (!tool) fail('invalid');
  function fields(schema: z.ZodObject) {
    const names = Object.keys(schema.shape).sort();
    if (!names.length) return '无';
    return (
      names.slice(0, 2).join('、') +
      (names.length > 2 ? ' 等' + names.length + '项' : '')
    );
  }
  return {
    name: tool.wireName,
    description:
      '服务声明只读。输入 ' +
      fields(tool.input) +
      '，返回 ' +
      fields(tool.output) +
      '。请核实服务来源及工具用途。',
  };
}
