import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { modern, syntheticService } from './service.fixture.js';

export function invocation(args = {}) {
  return {
    connectionId: randomUUID(),
    serviceId: randomUUID(),
    revision: 1,
    conversationId: randomUUID(),
    assistantId: randomUUID(),
    callId: randomUUID(),
    toolId: 'mcp.t' + randomUUID().replaceAll('-', '') + '@1',
    arguments: args,
  };
}

export function memory(
  version = modern,
  fault = '',
  adapt = (_msg, response) => response,
) {
  const receive = syntheticService(version, fault);
  const records = [];
  let closed = 0;
  return {
    kind: 'streamable-http',
    records,
    get closes() {
      return closed;
    },
    async post({ headers, body }, signal) {
      const msg = JSON.parse(Buffer.from(body));
      records.push({ msg, headers, signal });
      const response = await receive(msg);
      const adapted = await adapt(msg, response, signal);
      if (adapted instanceof Response) return adapted;
      if (!adapted) return new Response(null, { status: 202 });
      return Response.json(adapted, { status: adapted.error ? 400 : 200 });
    },
    async close() {
      closed++;
    },
  };
}

export function pipe(
  fault = '',
  adapt = (_msg, response) => response,
  version = modern,
) {
  const stdout = new PassThrough();
  const receive = syntheticService(version, fault);
  const records = [];
  return {
    kind: 'stdio',
    stdout,
    records,
    async write(bytes) {
      const msg = JSON.parse(Buffer.from(bytes));
      records.push(msg);
      const response = await receive(msg);
      if (!response) return;
      const value = adapt(msg, response);
      if (value === undefined) return;
      if (Buffer.isBuffer(value)) stdout.write(value);
      else stdout.write(JSON.stringify(value) + '\n');
    },
    async close() {
      stdout.end();
    },
  };
}

export function processTransport(version) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./stdio.fixture.js', import.meta.url)), version],
    {
      shell: false,
      cwd: import.meta.dirname,
      env: {},
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const done = once(child, 'close');
  const messages = [];
  return {
    kind: 'stdio',
    messages,
    // Deliberately split all frames inside names, UTF-8 and escaped strings.
    stdout: (async function* () {
      for await (const chunk of child.stdout)
        for (const byte of chunk) yield Buffer.from([byte]);
    })(),
    async write(bytes, signal) {
      signal.throwIfAborted();
      const text = Buffer.from(bytes).toString();
      assert.ok(text.endsWith('\n') && text.indexOf('\n') === text.length - 1);
      messages.push(JSON.parse(text));
      if (!child.stdin.write(bytes))
        await once(child.stdin, 'drain', { signal });
    },
    async close() {
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
      child.stdin.end();
      try {
        assert.deepEqual(await done, [0, null]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function httpTransport(version) {
  const receive = syntheticService(version);
  const messages = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const msg = JSON.parse(Buffer.concat(chunks));
      messages.push(msg);
      const current = msg.method === 'server/discover' || version === modern;
      assert.equal(req.url, '/fixture');
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['mcp-method'], current ? msg.method : undefined);
      assert.equal(
        req.headers['mcp-name'],
        current && msg.method === 'tools/call' ? msg.params.name : undefined,
      );
      assert.equal(
        req.headers['mcp-protocol-version'],
        current ? modern : msg.method === 'initialize' ? undefined : version,
      );
      if (!current && msg.method !== 'initialize')
        assert.equal(req.headers['mcp-session-id'], 'ephemeral');
      else assert.equal(req.headers['mcp-session-id'], undefined);
      const reply = await receive(msg);
      if (msg.method === 'initialize')
        res.setHeader('Mcp-Session-Id', 'ephemeral');
      if (!reply) return res.writeHead(202).end();
      if (msg.method !== 'tools/call')
        return res
          .writeHead(reply.error ? 400 : 200, {
            'Content-Type': 'application/json; charset=utf-8',
          })
          .end(JSON.stringify(reply));
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
      });
      const event =
        ': stream\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":' +
        reply.id +
        ',"result":' +
        JSON.stringify({ ...reply.result, _meta: { note: '仅测试' } }) +
        '}\r\n\r\n';
      const bytes = Buffer.from(event);
      const offset = bytes.indexOf('仅') + 1;
      res.write(bytes.subarray(0, offset));
      setImmediate(() => res.write(bytes.subarray(offset)));
      // Leave the response open. The terminal frame must release the stream.
    } catch {
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/fixture';
  return {
    kind: 'streamable-http',
    messages,
    async post({ body, headers }, signal) {
      return fetch(url, {
        method: 'POST',
        headers,
        body,
        signal,
        redirect: 'error',
        credentials: 'omit',
      });
    },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
