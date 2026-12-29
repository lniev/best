import {
  MCP_PROTOCOL_VERSIONS,
  type McpProtocolVersion,
} from '@best/contracts';
import { bounded, fail } from './errors.js';
import { readLines, readResponse, type Reply } from './frames.js';

export type HttpTransport = {
  kind: 'streamable-http';
  post(
    request: { headers: Readonly<Record<string, string>>; body: Uint8Array },
    signal: AbortSignal,
  ): Promise<Response>;
  close(): Promise<void>;
};
export type StdioTransport = {
  kind: 'stdio';
  stdout: AsyncIterable<Uint8Array>;
  write(bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
};

type Method = 'server/discover' | 'initialize' | 'tools/list' | 'tools/call';
type Notification = 'notifications/initialized' | 'notifications/cancelled';
type Params = Record<string, unknown>;
type Envelope = {
  jsonrpc: '2.0';
  id?: number;
  method: Method | Notification;
  params: Params;
};
type Pending = {
  id: number;
  progress: number;
  resolve: (reply: Reply) => void;
};

const [modern, legacy] = MCP_PROTOCOL_VERSIONS;
const clientInfo = { name: 'best', version: '1' };
const metadata = {
  'io.modelcontextprotocol/protocolVersion': modern,
  'io.modelcontextprotocol/clientInfo': clientInfo,
  'io.modelcontextprotocol/clientCapabilities': {},
};
const modernErrors = new Set([-32020, -32021, -32022]);

// Only a probe can return this value. Tool calls never enter negotiation.
export const legacyPeer = Symbol('legacy');
export class Wire {
  private session?: string;
  private pending?: Pending;
  private sequence = 0;
  private stopped = false;
  private expiredProbe?: number;
  private cancellation?: Promise<void>;

  constructor(
    private readonly transport: HttpTransport | StdioTransport,
    invalidate: () => void,
  ) {
    if (transport.kind === 'stdio') {
      void readLines(transport.stdout, (reply) => {
        if (
          reply &&
          reply.id === this.expiredProbe &&
          this.expiredProbe !== undefined
        )
          return;
        const current = this.pending;
        if (this.stopped || !current) fail();
        if (!reply) {
          if (++current.progress > 128) fail();
          return;
        }
        if (reply.id !== current.id) fail();
        this.pending = undefined;
        current.resolve(reply);
      }).catch(() => {
        if (!this.stopped) {
          this.stopped = true;
          invalidate();
        }
      });
    }
  }

  async close() {
    this.stopped = true;
    this.pending = undefined;
    await this.cancellation;
    this.session = undefined;
    await this.transport.close();
  }

  private async http(
    transport: HttpTransport,
    version: McpProtocolVersion,
    message: Envelope,
    signal: AbortSignal,
  ) {
    const { method, params } = message;
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    if (method !== 'initialize') headers['mcp-protocol-version'] = version;
    if (version === modern) {
      headers['mcp-method'] = method;
      if (method === 'tools/call') headers['mcp-name'] = String(params.name);
    } else if (this.session) headers['mcp-session-id'] = this.session;
    const response = await transport.post(
      {
        headers: Object.freeze(headers),
        body: Buffer.from(JSON.stringify(message)),
      },
      signal,
    );
    try {
      signal.throwIfAborted();
      if (response.redirected || response.type === 'opaqueredirect') fail();
      if (response.status === 401 || response.status === 403) fail('denied');
      if (method === 'server/discover' && response.status === 400) {
        const reply = await readResponse(response, signal, 'probe');
        if (
          reply &&
          (!('error' in reply) ||
            modernErrors.has(reply.error) ||
            (reply.id !== undefined && reply.id !== message.id))
        )
          fail();
        return legacyPeer;
      }
      const session = response.headers.get('mcp-session-id');
      if (session !== null) {
        if (version !== legacy || !/^[\x21-\x7e]{1,512}$/.test(session)) fail();
        if (method === 'initialize') this.session = session;
        else if (session !== this.session) fail();
      }
      if (message.id === undefined) {
        if (response.status !== 202) fail();
        return await readResponse(response, signal, 'empty');
      }
      if (response.status !== 200) fail();
      const type = response.headers
        .get('content-type')
        ?.split(';', 1)[0]
        .trim()
        .toLowerCase();
      if (type !== 'application/json' && type !== 'text/event-stream') fail();
      return await readResponse(
        response,
        signal,
        type === 'application/json' ? 'json' : 'sse',
      );
    } finally {
      if (response.body && !response.body.locked)
        void response.body.cancel().catch(() => {});
    }
  }

  private async send(
    version: McpProtocolVersion,
    message: Envelope,
    signal: AbortSignal,
    probeMs?: number,
  ) {
    signal.throwIfAborted();
    const transport = this.transport;
    if (transport.kind === 'streamable-http')
      return this.http(transport, version, message, signal);
    const bytes = Buffer.from(JSON.stringify(message) + '\n');
    const id = message.id;
    if (id === undefined) {
      await transport.write(bytes, signal);
      return;
    }
    const response = new Promise<Reply>((resolve) => {
      this.pending = { id, progress: 0, resolve };
    });
    try {
      await transport.write(bytes, signal);
      if (message.method !== 'server/discover' || !probeMs)
        return await bounded(signal, () => response);
      // Only auto-mode stdio probing has a silence window. Start it after
      // the write, never while a partial frame might still be in flight.
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const silent = new Promise<typeof legacyPeer>((resolve) => {
          timer = setTimeout(() => resolve(legacyPeer), probeMs);
        });
        const answer = await bounded(signal, () =>
          Promise.race([response, silent]),
        );
        if (answer === legacyPeer) {
          this.expiredProbe = id;
          await this.notify(
            version,
            'notifications/cancelled',
            { requestId: id },
            signal,
          );
        }
        return answer;
      } finally {
        clearTimeout(timer);
      }
    } finally {
      if (this.pending?.id === id) this.pending = undefined;
    }
  }

  private async notify(
    version: McpProtocolVersion,
    method: Notification,
    params: Params,
    signal: AbortSignal,
  ) {
    await bounded(signal, () =>
      this.send(version, { jsonrpc: '2.0', method, params }, signal),
    );
  }

  async initialize(signal: AbortSignal) {
    const result = await this.request(
      legacy,
      'initialize',
      { protocolVersion: legacy, capabilities: {}, clientInfo },
      signal,
    );
    if (result === legacyPeer) fail();
    return result;
  }

  async initialized(signal: AbortSignal) {
    await this.notify(legacy, 'notifications/initialized', {}, signal);
  }

  async request(
    version: McpProtocolVersion,
    method: Method,
    params: Params,
    signal: AbortSignal,
    probeMs?: number,
  ) {
    if (this.stopped) fail();
    const id = ++this.sequence;
    const message: Envelope = {
      jsonrpc: '2.0',
      id,
      method,
      params: version === modern ? { ...params, _meta: metadata } : params,
    };
    const cancel = () => {
      if (
        this.stopped ||
        id === this.expiredProbe ||
        method === 'initialize' ||
        (version === modern && this.transport.kind === 'streamable-http')
      )
        return;
      this.cancellation = this.notify(
        version,
        'notifications/cancelled',
        { requestId: id },
        AbortSignal.timeout(250),
      ).catch(() => {});
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const reply = await bounded(signal, () =>
        this.send(version, message, signal, probeMs),
      );
      if (reply === legacyPeer) return legacyPeer;
      if (!reply || reply.id !== id) fail();
      if ('error' in reply) {
        if (
          method === 'server/discover' &&
          this.transport.kind === 'stdio' &&
          !modernErrors.has(reply.error)
        )
          return legacyPeer;
        fail();
      }
      if (version === modern && reply.result.resultType !== 'complete') fail();
      if (version === legacy && 'resultType' in reply.result) fail();
      return reply.result;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  }
}
