import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import { vi } from 'vitest';
import { MCP_PROTOCOL_VERSIONS } from '@best/contracts';
import * as addresses from '../../../../../../src/modules/agent/mcp/remote/addresses.js';

export const host = 'clock.example.org';
export const [modern, legacy] = MCP_PROTOCOL_VERSIONS;
const loopback = '127.0.0.1';

// Generate a short-lived, single-host test trust anchor. Do not modify the
// process trust store, export a private key or disable certificate validation.
function certificate() {
  const root = mkdtempSync(join(tmpdir(), 'best-mcp-'));
  try {
    const config = join(root, 'cert.cnf');
    const key = join(root, 'key.pem');
    writeFileSync(
      config,
      [
        '[req]',
        'prompt=no',
        'distinguished_name=dn',
        'x509_extensions=ext',
        '[dn]',
        'CN=' + host,
        '[ext]',
        'subjectAltName=DNS:' + host,
        'basicConstraints=critical,CA:TRUE',
        'extendedKeyUsage=serverAuth',
      ].join('\n') + '\n',
    );
    const cert = execFileSync(
      'openssl',
      [
        'req',
        '-new',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-config',
        config,
        '-keyout',
        key,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH } },
    );
    return { cert, key: readFileSync(key) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

type RecordOfPost = {
  method: string;
  id?: number;
  params: {
    cursor?: string;
    name?: string;
    arguments?: { metres: number };
    requestId?: number;
  };
  headers: IncomingHttpHeaders;
  url?: string;
  raw: string;
};
export type Handler = (entry: RecordOfPost, res: ServerResponse) => void;
export function service(version: string): Handler {
  const current = version === modern;
  const info = { name: 'fixture', version: '1' };
  return ({ id, method, params }, res) => {
    if (method.startsWith('notifications/')) {
      res.writeHead(202).end();
      return;
    }
    if (!current && method === 'server/discover') {
      res.writeHead(400, { 'content-length': 0 }).end();
      return;
    }
    const respond = (result: object) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id,
        result: current
          ? {
              resultType: 'complete',
              _meta: { 'io.modelcontextprotocol/serverInfo': info },
              ...result,
            }
          : result,
      });
    const cached = current ? { ttlMs: 0, cacheScope: 'private' } : {};
    res.setHeader('content-type', 'application/json; charset=UTF-8');
    res.setHeader('set-cookie', 'ignored=fixture');
    if (method === 'server/discover') {
      res.end(
        respond({
          ...cached,
          supportedVersions: [modern],
          capabilities: { tools: {} },
        }),
      );
    } else if (method === 'initialize') {
      res.setHeader('mcp-session-id', 'fixture-session');
      res.end(
        respond({
          protocolVersion: legacy,
          capabilities: { tools: {} },
          serverInfo: info,
        }),
      );
    } else if (method === 'tools/list') {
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
      res.end(
        respond({
          ...cached,
          ...(params.cursor
            ? { tools: [definition] }
            : { tools: [], nextCursor: 'page2' }),
        }),
      );
    } else if (method === 'tools/call') {
      res.setHeader('content-type', 'text/event-stream');
      const result = respond({
        content: [],
        structuredContent: { centimetres: params.arguments!.metres * 100 },
      });
      res.write('data: ' + result.slice(0, 10));
      res.write(result.slice(10) + '\n\n');
      // Intentionally leave SSE open. The client owns reader cancellation.
    } else res.writeHead(500).end();
  };
}

export async function fixture() {
  const options = certificate();
  const posts: RecordOfPost[] = [];
  const settings = { trusted: true, handler: service(modern) };
  const server = https.createServer(options, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const entry = {
        ...JSON.parse(raw),
        raw,
        url: req.url,
        headers: req.headers,
      };
      posts.push(entry);
      settings.handler(entry, res);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, loopback, resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('missing fixture');
  const port = address.port;
  const realRequest = https.request;
  const requests: https.RequestOptions[] = [];
  const sockets = new Set<TLSSocket>();
  server.on('secureConnection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  function inject() {
    const resolve = vi
      .spyOn(addresses, 'resolvePublicAddresses')
      .mockResolvedValue([loopback]);
    vi.spyOn(https, 'request').mockImplementation(
      (input: https.RequestOptions | string | URL) => {
        if (
          typeof input !== 'object' ||
          input instanceof URL ||
          (input.hostname !== loopback && input.hostname !== '93.184.216.34') ||
          input.port !== 443
        )
          throw new Error('blocked');
        requests.push(input);
        return realRequest({
          ...input,
          hostname: loopback,
          port,
          ca: settings.trusted ? options.cert : [],
        });
      },
    );
    return resolve;
  }
  return {
    posts,
    requests,
    settings,
    inject,
    sockets,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
