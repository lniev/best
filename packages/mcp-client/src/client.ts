import { isDeepStrictEqual } from 'node:util';
import {
  CLOUD_TOOL_LIMITS,
  MCP_PROTOCOL_VERSIONS,
  automationInvocationSchema,
  mcpInvocationSchema,
  mcpProtocolVersionSchema,
  mcpResultSchema,
  pluginAppInvocationSchema,
  type AutomationInvocation,
  type PluginAppInvocation,
  type McpInvocation,
  type McpResult,
  type McpProtocolVersion,
} from '@best/contracts';
import {
  CallToolResultSchema,
  DiscoverResultSchema,
  InitializeResultSchema,
  ListToolsResultSchema,
} from '@modelcontextprotocol/core';
import type { z } from 'zod';
import { bounded, fail, McpClientError } from './errors.js';
import {
  compileTool,
  type DiscoveredTool,
  restoreTool,
  publishTool,
} from './declaration.js';
import {
  legacyPeer,
  Wire,
  type HttpTransport,
  type StdioTransport,
} from './wire.js';

export type McpClientOptions = {
  protocolVersion?: McpProtocolVersion | 'auto';
  timeoutMs?: number;
  onInvalidated?: () => void;
};
export type ToolSnapshot = Readonly<{
  protocolVersion: McpProtocolVersion;
  tools: readonly DiscoveredTool[];
  unsupported: readonly string[];
}>;
interface ProtocolClient<Request> {
  discover(signal: AbortSignal): Promise<ToolSnapshot>;
  call(
    tool: DiscoveredTool,
    request: Request,
    signal: AbortSignal,
  ): Promise<McpResult>;
  close(): Promise<void>;
}

export type McpClient = ProtocolClient<McpInvocation>;
export type AppMcpClient = ProtocolClient<PluginAppInvocation>;
export type SubscriptionMcpClient = ProtocolClient<AutomationInvocation>;

const [modern, legacy] = MCP_PROTOCOL_VERSIONS;

function cacheable(result: Record<string, unknown>) {
  if (
    typeof result.ttlMs !== 'number' ||
    !Number.isSafeInteger(result.ttlMs) ||
    result.ttlMs < 0 ||
    (result.cacheScope !== 'public' && result.cacheScope !== 'private')
  )
    fail();
}

async function negotiate(
  wire: Wire,
  preference: McpProtocolVersion | 'auto',
  signal: AbortSignal,
  timeout: number,
) {
  if (preference !== legacy) {
    const probe = await wire.request(
      modern,
      'server/discover',
      {},
      signal,
      preference === 'auto'
        ? Math.min(1500, Math.floor(timeout / 3))
        : undefined,
    );
    if (probe !== legacyPeer) {
      cacheable(probe);
      const response = DiscoverResultSchema.safeParse(probe);
      if (
        !response.success ||
        !response.data.supportedVersions.includes(modern) ||
        !response.data.capabilities.tools
      )
        fail();
      return modern;
    }
    if (preference !== 'auto') fail();
  }
  const init = InitializeResultSchema.safeParse(await wire.initialize(signal));
  if (
    !init.success ||
    init.data.protocolVersion !== legacy ||
    !init.data.capabilities.tools
  )
    fail();
  await wire.initialized(signal);
  return legacy;
}

async function list(
  wire: Wire,
  version: McpProtocolVersion,
  signal: AbortSignal,
) {
  const names = new Set<string>();
  const cursors = new Set<string>();
  const tools = new Map<DiscoveredTool, DiscoveredTool>();
  const unsupported: string[] = [];
  let cursor: string | undefined;
  let total = 0;
  do {
    const raw = await wire.request(
      version,
      'tools/list',
      cursor ? { cursor } : {},
      signal,
    );
    if (raw === legacyPeer) fail();
    if (version === modern) cacheable(raw);
    total += Buffer.byteLength(JSON.stringify(raw));
    if (
      total > 2 * 1024 * 1024 ||
      !Array.isArray(raw.tools) ||
      names.size + raw.tools.length > 256 ||
      !ListToolsResultSchema.safeParse(raw).success
    )
      fail();
    // Use original definitions, not a projection that may have stripped
    // unknown validation keywords or outbound header annotations.
    for (const definition of raw.tools) {
      const name: unknown = definition.name;
      if (
        typeof name !== 'string' ||
        !/^[a-zA-Z0-9_.-]{1,128}$/.test(name) ||
        names.has(name)
      )
        fail();
      names.add(name);
      const tool = compileTool(definition, name);
      if (!tool) {
        unsupported.push(name);
        continue;
      }
      // Do not share mutable Zod internals with the consumer.
      const validators = restoreTool(publishTool(tool));
      if (!validators) fail();
      tools.set(tool, validators);
    }
    if (raw.nextCursor === undefined) break;
    if (
      typeof raw.nextCursor !== 'string' ||
      !raw.nextCursor ||
      raw.nextCursor.length > 1024 ||
      cursors.size >= 31 ||
      cursors.has(raw.nextCursor)
    )
      fail();
    cursor = raw.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  return {
    tools,
    snapshot: Object.freeze({
      protocolVersion: version,
      tools: Object.freeze([...tools.keys()]),
      unsupported: Object.freeze(unsupported),
    }),
  };
}

export function createMcpClient(
  transport: HttpTransport | StdioTransport,
  options: McpClientOptions = {},
): McpClient {
  return createClient(transport, options, mcpInvocationSchema);
}

// App invocations have no turn. Only the remote adapter can use this branch,
// and it must pin the exact protocol of the reviewed catalog entry.
export function createAppMcpClient(
  transport: HttpTransport,
  protocolVersion: McpProtocolVersion,
): AppMcpClient {
  if (
    transport.kind !== 'streamable-http' ||
    !mcpProtocolVersionSchema.safeParse(protocolVersion).success
  )
    fail('invalid');
  return createClient(
    transport,
    { protocolVersion, timeoutMs: 10000 },
    pluginAppInvocationSchema,
  );
}

// Subscription identity is local routing metadata, never a chat or app grant.
export function createSubscriptionMcpClient(
  transport: HttpTransport,
  protocolVersion: McpProtocolVersion,
): SubscriptionMcpClient {
  if (
    transport.kind !== 'streamable-http' ||
    !mcpProtocolVersionSchema.safeParse(protocolVersion).success
  )
    fail('invalid');
  return createClient(
    transport,
    { protocolVersion, timeoutMs: 10000 },
    automationInvocationSchema,
  );
}

function createClient<
  Request extends McpInvocation | PluginAppInvocation | AutomationInvocation,
>(
  transport: HttpTransport | StdioTransport,
  options: McpClientOptions,
  schema: z.ZodType<Request>,
): ProtocolClient<Request> {
  const preference = options.protocolVersion ?? 'auto';
  const timeout = options.timeoutMs ?? 5000;
  if (
    !Number.isSafeInteger(timeout) ||
    timeout < 1 ||
    timeout > CLOUD_TOOL_LIMITS.timeoutMs ||
    (preference !== 'auto' &&
      !mcpProtocolVersionSchema.safeParse(preference).success)
  )
    fail('invalid');
  const onInvalidated = options.onInvalidated;
  const lifetime = new AbortController();
  const consumed = new Set<string>();
  let closing: Promise<void> | undefined;
  let busy = false;
  let version: McpProtocolVersion | undefined;
  let tools = new Map<DiscoveredTool, DiscoveredTool>();
  const wire = new Wire(transport, () => invalidate());

  function close() {
    if (!closing) {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), 1500);
      closing = Promise.resolve()
        .then(() => bounded(deadline.signal, () => wire.close()))
        .catch(() => fail())
        .finally(() => clearTimeout(timer));
      lifetime.abort();
      tools.clear();
      consumed.clear();
    }
    return closing;
  }

  function invalidate() {
    if (closing) return;
    void close().catch(() => {});
    try {
      void Promise.resolve(onInvalidated?.()).catch(() => {});
    } catch {
      /* No adapter errors escape. */
    }
  }

  async function run<T>(
    parent: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (parent.aborted) fail('cancelled');
    if (busy || closing) fail();
    busy = true;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeout);
    const signal = AbortSignal.any([parent, deadline.signal, lifetime.signal]);
    try {
      return await bounded(signal, () => work(signal));
    } catch (error) {
      const reason = parent.aborted
        ? 'cancelled'
        : deadline.signal.aborted
          ? 'timeout'
          : lifetime.signal.aborted
            ? 'unavailable'
            : error instanceof McpClientError
              ? error.reason
              : 'unavailable';
      if (reason !== 'execution') invalidate();
      fail(reason);
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }

  return {
    close,
    discover(signal) {
      return run(signal, async (operation) => {
        tools.clear();
        version ??= await negotiate(wire, preference, operation, timeout);
        const next = await list(wire, version, operation);
        operation.throwIfAborted();
        tools = next.tools;
        return next.snapshot;
      });
    },
    async call(tool, request, signal) {
      if (signal.aborted) fail('cancelled');
      if (closing || busy) fail();
      const bound = tools.get(tool);
      const selected = version;
      if (!bound || !selected) fail('denied');
      const parsed = schema.safeParse(request);
      if (!parsed.success) fail('invalid');
      const { callId, arguments: args } = parsed.data;
      const input = bound.input.safeParse(args);
      if (!input.success || !isDeepStrictEqual(args, input.data))
        fail('invalid');
      if (consumed.has(callId) || consumed.size >= 4096) fail('denied');
      consumed.add(callId);
      return run(signal, async (operation) => {
        const raw = await wire.request(
          selected,
          'tools/call',
          { name: bound.wireName, arguments: args },
          operation,
        );
        if (
          raw === legacyPeer ||
          !Array.isArray(raw.content) ||
          !CallToolResultSchema.safeParse(raw).success
        )
          fail();
        if (raw.isError) fail('execution');
        const result = mcpResultSchema.safeParse({
          callId,
          output: raw.structuredContent,
        });
        if (!result.success) fail();
        const output = bound.output.safeParse(result.data.output);
        if (
          !output.success ||
          !isDeepStrictEqual(output.data, result.data.output)
        )
          fail();
        return result.data;
      });
    },
  };
}
