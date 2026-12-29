import https from 'node:https';
import { TLSSocket, checkServerIdentity } from 'node:tls';
import { McpClientError, type HttpTransport } from '@best/mcp-client';
import { resolvePublicAddresses } from './addresses.js';
import { incoming, outgoing } from './http-message.js';
import type { RemoteTarget } from './target.js';

type Check = (signal: AbortSignal) => Promise<void>;

function exchange(
  target: RemoteTarget,
  address: string,
  message: ReturnType<typeof outgoing>,
  signal: AbortSignal,
  check: Check,
  beforeCall?: Check,
) {
  return new Promise<Response>((resolve, reject) => {
    const request = https.request({
      method: 'POST',
      hostname: address,
      port: 443,
      servername: target.hostname,
      path: target.pathname,
      agent: false,
      rejectUnauthorized: true,
      checkServerIdentity,
      minVersion: 'TLSv1.2',
      maxHeaderSize: 16 * 1024,
      signal,
      headers: {
        host: target.hostname,
        connection: 'close',
        'content-length': message.body.length,
        ...message.headers,
      },
    });
    // The byte cap remains in force. Never let Node silently truncate the
    // fields used to check duplicate Content-Type or session headers.
    request.maxHeadersCount = 0;
    function fail(error?: unknown) {
      request.destroy();
      reject(
        error instanceof McpClientError
          ? error
          : new McpClientError('unavailable'),
      );
    }
    request.on('error', fail);
    request.once('upgrade', (_response, socket) => {
      socket.destroy();
      fail();
    });
    request.once('socket', (socket) => {
      if (!(socket instanceof TLSSocket)) return fail();
      socket.once('secureConnect', () => {
        if (!socket.authorized || socket.remoteAddress !== address)
          return fail();
        // No HTTP bytes, session or bearer before peer verification and the
        // last authorization check. No redirects, proxy or retry agent.
        void check(signal)
          .then(async () => {
            signal.throwIfAborted();
            if (message.method === 'tools/call' && beforeCall) {
              // Consume the app decision only on the verified socket, never
              // during lookup, negotiation, listing or cancellation.
              if (request.destroyed) return fail();
              await beforeCall(signal);
              signal.throwIfAborted();
            }
            if (request.destroyed) return fail();
            if (target.credential)
              request.setHeader('authorization', 'Bearer ' + target.credential);
            request.end(message.body);
          })
          .catch(fail);
      });
    });
    request.once('response', (response) => {
      try {
        if (!request.writableEnded) throw new McpClientError('unavailable');
        resolve(incoming(response, message.method));
      } catch (error) {
        response.destroy();
        fail(error);
      }
    });
  });
}

// Internal capability. Only scoped remote clients own this transport. Pin the
// first vetted IP across the whole discovery/call lifetime, including legacy
// cancellation notifications. A DNS change never triggers silent failover.
export function createHttpsTransport(
  initialTarget: RemoteTarget,
  revoked: AbortSignal,
  authorize: () => Check,
  beforeCall?: Check,
): HttpTransport {
  let target: RemoteTarget | undefined = initialTarget;
  let pinned: string | undefined;
  const lifetime = new AbortController();
  return {
    kind: 'streamable-http',
    async post(request, parent) {
      const signal = AbortSignal.any([
        parent,
        revoked,
        lifetime.signal,
        AbortSignal.timeout(10000),
      ]);
      try {
        signal.throwIfAborted();
        const destination = target;
        if (!destination) throw new McpClientError('unavailable');
        const message = outgoing(request);
        const check = authorize();
        await check(signal);
        const addresses = await resolvePublicAddresses(
          destination.hostname,
          signal,
        );
        signal.throwIfAborted();
        pinned ??= addresses[0];
        if (!pinned || !addresses.includes(pinned))
          throw new McpClientError('denied');
        if (beforeCall) {
          await check(signal);
          signal.throwIfAborted();
        }
        return await exchange(
          destination,
          pinned,
          message,
          signal,
          check,
          beforeCall,
        );
      } catch (error) {
        if (signal.aborted) throw new McpClientError('cancelled');
        if (error instanceof McpClientError) throw error;
        throw new McpClientError('unavailable');
      }
    },
    async close() {
      target = undefined;
      lifetime.abort();
    },
  };
}
