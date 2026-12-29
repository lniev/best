import { expect, it } from 'vitest';
import { outgoing } from '../../../../../../src/modules/agent/mcp/remote/http-message.js';
import { MCP_PROTOCOL_VERSIONS } from '@best/contracts';

it('allows only the exact SDK headers, method and tool name for the emitted request', () => {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-method': 'tools/call',
    'mcp-name': 'convert',
    'mcp-protocol-version': MCP_PROTOCOL_VERSIONS[0],
  };
  const body = Buffer.from(
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'convert' },
      id: 2,
    }),
  );
  expect(outgoing({ headers, body }).headers).toEqual(headers);
  for (const key of [
    'cookie',
    'authorization',
    'Authorization',
    'x-user',
    'x-api-key',
    'proxy-authorization',
    'host',
    'origin',
    'referer',
    'mcp-session-id',
    'mcp-name',
    'mcp-method',
    'mcp-protocol-version',
    'accept',
    'content-type',
  ]) {
    expect(() =>
      outgoing({ headers: { ...headers, [key]: 'foreign' }, body }),
    ).toThrow();
  }
  for (const name of ['bad\r\nCookie', 'a'.repeat(129)]) {
    const bad = Buffer.from(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name },
        id: 2,
      }),
    );
    expect(() =>
      outgoing({ headers: { ...headers, 'mcp-name': name }, body: bad }),
    ).toThrow();
  }
  expect(() => outgoing({ headers, body: Buffer.alloc(16385) })).toThrow();
});
