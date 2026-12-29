import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  definitions,
  legacy,
  metadata,
  modern,
  syntheticService,
} from './mcp.fixture.js';

const invalid = () => {
  throw new Error('unavailable');
};

export async function loopback(version, fault = '') {
  const receive = syntheticService(version, fault);
  const observations = {
    cancelled: [],
    closed: 0,
    requests: 0,
    calls: 0,
    redirects: 0,
  };
  const token = 'Bearer synthetic-only';
  const session = 'synthetic-session';
  const server = createServer(async (req, res) => {
    try {
      if (req.url !== '/mcp') {
        observations.redirects++;
        res.writeHead(403).end();
        return;
      }
      observations.requests++;
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.authorization, token);
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers['content-type'], 'application/json');
      assert.equal(req.headers.accept, 'application/json, text/event-stream');
      let body = '';
      for await (const chunk of req) body += chunk;
      const msg = JSON.parse(body);
      const { method, params } = msg;
      if (version === modern) {
        assert.equal(req.headers['mcp-method'], method);
        assert.equal(
          req.headers['mcp-name'],
          method === 'tools/call' ? params.name : undefined,
        );
        assert.equal(req.headers['mcp-session-id'], undefined);
      } else if (method !== 'initialize') {
        assert.equal(req.headers['mcp-session-id'], session);
      }
      if (method !== 'initialize')
        assert.equal(req.headers['mcp-protocol-version'], version);
      if (fault === 'redirect') {
        res.writeHead(307, { Location: '/redirected' }).end();
        return;
      }
      if (method === 'notifications/cancelled')
        observations.cancelled.push(params.requestId);
      if (method === 'initialize') res.setHeader('Mcp-Session-Id', session);
      if (method === 'tools/call') {
        observations.calls++;
        res.on('close', () => {
          if (!res.writableEnded) observations.closed++;
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': open\n\n');
      }
      const response = await receive(msg);
      if (res.destroyed) return;
      if (!response) res.writeHead(202).end();
      else if (method === 'tools/call')
        res.end('event: message\ndata: ' + JSON.stringify(response) + '\n\n');
      else
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(response));
    } catch {
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  let sessionId;
  return {
    observations,
    async send(message, signal) {
      const headers = {
        Authorization: token,
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      };
      if (message.method !== 'initialize')
        headers['MCP-Protocol-Version'] = version;
      if (version === modern) {
        headers['Mcp-Method'] = message.method;
        if (message.method === 'tools/call')
          headers['Mcp-Name'] = message.params.name;
      } else if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      });
      if (!message.id) {
        if (
          response.status !== 202 ||
          (await response.arrayBuffer()).byteLength !== 0
        )
          invalid();
        return;
      }
      if (message.method === 'initialize') {
        sessionId = response.headers.get('Mcp-Session-Id');
        if (!/^[\x21-\x7e]{1,128}$/.test(sessionId ?? '')) invalid();
      }
      if (response.status !== 200) invalid();
      const type = response.headers.get('content-type');
      if (type !== 'application/json' && type !== 'text/event-stream')
        invalid();
      // Deliberately support only the fixture's single data line and LF framing.
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let bytes = 0;
      let body = '';
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > 32768) invalid();
        body += decoder.decode(chunk, { stream: true });
        if (type === 'text/event-stream') {
          const data = body.match(/(?:^|\n)data: ([^\n]+)\n\n/);
          if (data) return JSON.parse(data[1]);
        }
      }
      if (type !== 'application/json') invalid();
      return JSON.parse(body + decoder.decode());
    },
    async close() {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}

const confirmations = new WeakMap();
export function localConsent(version, fault = '') {
  const approval = {};
  confirmations.set(approval, { version, fault });
  return approval;
}
export function stdio(version, consent, fault = '') {
  const config = confirmations.get(consent);
  confirmations.delete(consent);
  if (!config || config.version !== version || config.fault !== fault)
    throw new Error('denied');
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL('./mcp-stdio.fixture.js', import.meta.url)),
      version,
      fault,
    ],
    {
      shell: false,
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
      cwd: import.meta.dirname,
    },
  );
  const closed = once(child, 'close');
  const observations = { cancelled: [], calls: 0 };
  const pending = new Map();
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on(
    'line',
    (line) => {
      if (Buffer.byteLength(line) > 32768) return child.kill();
      const message = JSON.parse(line);
      pending.get(message.id)?.resolve(message);
    },
  );
  child.once('close', () => {
    for (const item of pending.values()) item.reject(new Error('disconnected'));
  });
  return {
    observations,
    async send(message, signal) {
      if (message.method === 'tools/call') observations.calls++;
      if (message.method === 'notifications/cancelled')
        observations.cancelled.push(message.params.requestId);
      const line = JSON.stringify(message) + '\n';
      if (!message.id) {
        child.stdin.write(line);
        return;
      }
      const { promise, resolve, reject } = Promise.withResolvers();
      pending.set(message.id, { resolve, reject });
      const stop = () => reject(new Error('cancelled'));
      signal.addEventListener('abort', stop, { once: true });
      try {
        child.stdin.write(line);
        return await promise;
      } finally {
        signal.removeEventListener('abort', stop);
        pending.delete(message.id);
      }
    },
    async close() {
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      try {
        assert.deepEqual(await closed, [0, null]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function rpc(transport, wire, version) {
  let seq = 0;
  let discovered = new Set();
  async function request(method, params, signal = AbortSignal.timeout(3000)) {
    const id = ++seq;
    signal.throwIfAborted();
    try {
      const reply = await wire.send(
        {
          jsonrpc: '2.0',
          id,
          method,
          params: version === modern ? { ...params, _meta: metadata } : params,
        },
        signal,
      );
      signal.throwIfAborted();
      if (
        reply?.id !== id ||
        reply.jsonrpc !== '2.0' ||
        'error' in reply ||
        !reply.result ||
        (version === modern && reply.result.resultType !== 'complete')
      )
        invalid();
      if (
        version === modern &&
        method !== 'tools/call' &&
        (reply.result.cacheScope !== 'private' || reply.result.ttlMs !== 0)
      )
        invalid();
      return reply.result;
    } catch {
      if (signal.aborted) {
        if (
          method !== 'initialize' &&
          (version === legacy || transport === 'stdio')
        ) {
          await wire
            .send(
              {
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: id },
              },
              AbortSignal.timeout(500),
            )
            .catch(() => {});
        }
        throw new Error(
          signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled',
        );
      }
      invalid();
    }
  }
  return {
    async discover() {
      discovered.clear();
      const result =
        version === modern
          ? await request('server/discover', {})
          : await request('initialize', {
              protocolVersion: legacy,
              capabilities: {},
              clientInfo: metadata['io.modelcontextprotocol/clientInfo'],
            });
      if (
        !result.capabilities?.tools ||
        !(version === modern
          ? result.supportedVersions?.includes(modern)
          : result.protocolVersion === legacy)
      )
        invalid();
      if (version === legacy)
        await wire.send(
          {
            jsonrpc: '2.0',
            method: 'notifications/initialized',
          },
          AbortSignal.timeout(3000),
        );
      const seen = new Set();
      const names = new Set();
      let cursor;
      do {
        const page = await request('tools/list', cursor ? { cursor } : {});
        for (const tool of page.tools) {
          if (
            names.has(tool.name) ||
            !definitions.some((reviewed) => isDeepStrictEqual(tool, reviewed))
          )
            invalid();
          names.add(tool.name);
        }
        cursor = page.nextCursor;
        if (cursor === undefined) break;
        if (
          typeof cursor !== 'string' ||
          !cursor ||
          seen.has(cursor) ||
          seen.size >= 8
        )
          invalid();
        seen.add(cursor);
      } while (cursor);
      discovered = names;
      return [...names];
    },
    async call(example, args, signal) {
      if (!discovered.has(example.name)) invalid();
      const input = example.input.safeParse(args);
      if (!input.success) throw new Error('invalid');
      const result = await request(
        'tools/call',
        { name: example.name, arguments: input.data },
        signal,
      );
      if (result.isError || result.resultType === 'input_required') invalid();
      const parsed = example.output.safeParse(result.structuredContent);
      if (!parsed.success) invalid();
      return parsed.data;
    },
  };
}
