import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { MCP_PROTOCOL_VERSIONS } from '@best/contracts';
import { McpClientError, type HttpTransport } from '@best/mcp-client';

const [modern, legacy] = MCP_PROTOCOL_VERSIONS;
const maxResponse = 512 * 1024;
const sessionId = /^[\x21-\x7e]{1,512}$/;
const contentType =
  /^(application\/json|text\/event-stream)(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i;

function invalid(): never {
  throw new McpClientError('unavailable');
}

// This boundary receives M2's serialized envelopes only. Rebuild the headers
// instead of merging any request context or an upstream list of header names.
export function outgoing(request: Parameters<HttpTransport['post']>[0]) {
  if (!request.body.length || request.body.length > 16 * 1024) invalid();
  const body = Buffer.from(request.body);
  const message: unknown = JSON.parse(
    new TextDecoder('utf8', { fatal: true }).decode(body),
  );
  if (
    !message ||
    typeof message !== 'object' ||
    !('method' in message) ||
    !('jsonrpc' in message) ||
    message.jsonrpc !== '2.0' ||
    !('params' in message) ||
    !message.params ||
    typeof message.params !== 'object'
  )
    invalid();
  const { method, params } = message;
  const version = request.headers['mcp-protocol-version'];
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (method === 'initialize') {
    if (!('protocolVersion' in params) || params.protocolVersion !== legacy)
      invalid();
  } else if (version === modern) {
    if (
      method !== 'server/discover' &&
      method !== 'tools/list' &&
      method !== 'tools/call'
    )
      invalid();
    headers['mcp-protocol-version'] = modern;
    headers['mcp-method'] = method;
    if (method === 'tools/call') {
      if (
        !('name' in params) ||
        typeof params.name !== 'string' ||
        !/^[a-zA-Z0-9_.-]{1,128}$/.test(params.name)
      )
        invalid();
      headers['mcp-name'] = params.name;
    }
  } else if (version === legacy) {
    if (
      method !== 'tools/list' &&
      method !== 'tools/call' &&
      method !== 'notifications/initialized' &&
      method !== 'notifications/cancelled'
    )
      invalid();
    headers['mcp-protocol-version'] = legacy;
    const session = request.headers['mcp-session-id'];
    if (session !== undefined) {
      if (!sessionId.test(session)) invalid();
      headers['mcp-session-id'] = session;
    }
  } else invalid();
  if (!isDeepStrictEqual(request.headers, headers)) invalid();
  return { headers, body, method };
}

function one(response: IncomingMessage, key: string) {
  const values = response.headersDistinct[key];
  if (values && values.length !== 1) invalid();
  return values?.[0];
}

export function incoming(response: IncomingMessage, method: string) {
  const status = response.statusCode;
  if (status === 401 || status === 403) throw new McpClientError('denied');
  const notification = method.startsWith('notifications/');
  const probe = method === 'server/discover' && status === 400;
  if (notification ? status !== 202 : status !== 200 && !probe) invalid();
  const type = one(response, 'content-type');
  const length = one(response, 'content-length');
  const session = one(response, 'mcp-session-id');
  const coding = one(response, 'transfer-encoding');
  if (
    one(response, 'content-encoding') !== undefined ||
    (coding !== undefined && coding.toLowerCase() !== 'chunked') ||
    (type !== undefined && !contentType.test(type)) ||
    (!notification && !probe && !type) ||
    (probe && type && !/^application\/json/i.test(type)) ||
    (session !== undefined && !sessionId.test(session))
  )
    invalid();
  const limit = notification || !type ? 0 : maxResponse;
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > limit))
    invalid();

  const headers = new Headers();
  if (type) headers.set('content-type', type);
  if (session) headers.set('mcp-session-id', session);
  const iterator = response[Symbol.asyncIterator]();
  let bytes = 0;
  // One pending read at most. Closing the Fetch reader must also tear down
  // a peer that keeps streaming after its final JSON-RPC result.
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const item = await iterator.next();
          if (item.done) {
            if (!response.complete) invalid();
            controller.close();
            return;
          }
          const chunk: unknown = item.value;
          if (
            !(chunk instanceof Uint8Array) ||
            (bytes += chunk.byteLength) > limit
          )
            invalid();
          controller.enqueue(chunk);
        } catch {
          response.destroy();
          controller.error(new McpClientError('unavailable'));
        }
      },
      cancel() {
        response.destroy();
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body, { status, headers });
}
