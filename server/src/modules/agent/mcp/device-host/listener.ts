import { constants, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { isIP, type Socket } from 'node:net';
import { createServer, type TLSSocket } from 'node:tls';
import { z } from 'zod';
import { hash, id, requireDevice, ticket } from '../device/channel.js';

const configSchema = z.strictObject({
  endpoint: z.string().max(270),
  bind: z.string().refine((value) => isIP(value) !== 0),
  cert: z.string().min(1).max(65536),
  key: z.string().min(1).max(16384),
  devices: z
    .array(
      z.strictObject({
        userId: z.int().positive().max(2147483647),
        keyHash: hash,
      }),
    )
    .min(1)
    .max(4096)
    .readonly(),
});
export type DeviceHostConfig = Readonly<z.infer<typeof configSchema>>;

export function settings(config: DeviceHostConfig | undefined) {
  const value =
    config ?? (JSON.parse(process.env.MCP_DEVICE_HOST ?? 'null') as unknown);
  const { endpoint, bind, key, cert, devices } = configSchema.parse(value);
  const trusted = new Map(devices.map((d) => [d.keyHash, d.userId]));
  const url = new URL(endpoint);
  const leaf = new X509Certificate(cert);
  requireDevice(
    trusted.size === devices.length &&
      endpoint === 'tls://' + url.host &&
      !isIP(url.hostname) &&
      url.hostname.length <= 253 &&
      url.hostname
        .split('.')
        .every((name) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) &&
      Number(url.port) > 0 &&
      leaf.checkHost(url.hostname, { subject: 'never' }) &&
      Date.parse(leaf.validFrom) <= Date.now() &&
      Date.now() < Date.parse(leaf.validTo),
  );
  return { endpoint, bind, port: Number(url.port), key, cert, trusted };
}

const hello = z.tuple([
  z.literal('hello'),
  ticket,
  z.string().length(60),
  id.nullable(),
  z.int().positive(),
  z.int().nonnegative(),
]);
type Accept = (
  socket: TLSSocket,
  credential: string,
  spki: string,
  deviceId: string | null,
) => void;

// Only peek at a complete, bounded, canonical hello. No second parser may
// interpret the ticket differently. X2 receives the original bytes intact.
function admit(socket: TLSSocket, accept: Accept) {
  if (
    socket.alpnProtocol !== 'best-mcp/2' ||
    socket.getProtocol() !== 'TLSv1.3' ||
    socket.isSessionReused()
  ) {
    socket.destroy();
    return;
  }
  const timer = setTimeout(() => socket.destroy(), 15_000);
  socket.once('close', () => clearTimeout(timer));
  socket.on('error', () => socket.destroy());
  let prefix = Buffer.alloc(0);
  const read = (chunk: Buffer) => {
    try {
      requireDevice(prefix.length + chunk.length <= 512);
      prefix = Buffer.concat([prefix, chunk]);
      if (!prefix.includes(10)) return;
      socket.pause();
      socket.off('data', read);
      clearTimeout(timer);
      const frame = hello.parse(JSON.parse(prefix.toString('utf8')));
      requireDevice(prefix.equals(Buffer.from(JSON.stringify(frame) + '\n')));
      socket.unshift(prefix);
      accept(socket, frame[1], frame[2], frame[3]);
    } catch {
      socket.destroy();
    }
  };
  socket.on('data', read);
}

export class DeviceListener {
  private readonly server;
  private readonly clients = new Set<Socket>();
  private readonly count = new Map<string, number>();
  private reset = 0;
  private attempts = 0;

  constructor(
    private readonly config: ReturnType<typeof settings>,
    accept: Accept,
  ) {
    this.server = createServer(
      {
        key: config.key,
        cert: config.cert,
        minVersion: 'TLSv1.3',
        maxVersion: 'TLSv1.3',
        ALPNProtocols: ['best-mcp/2'],
        handshakeTimeout: 5000,
        secureOptions: constants.SSL_OP_NO_TICKET,
      },
      (socket) => admit(socket, accept),
    );
    this.server.maxConnections = 256;
    this.server.on('tlsClientError', (_error, socket) => socket.destroy());
    this.server.prependListener('connection', (socket: Socket) => {
      const ip = socket.remoteAddress;
      const now = Date.now();
      if (now >= this.reset) {
        this.count.clear();
        this.reset = now + 10_000;
        this.attempts = 0;
      }
      if (!ip || ++this.attempts > 256 || (this.count.get(ip) ?? 0) >= 20) {
        socket.destroy();
        return;
      }
      this.count.set(ip, (this.count.get(ip) ?? 0) + 1);
      this.clients.add(socket);
      socket.once('close', () => this.clients.delete(socket));
    });
  }
  async listen(failed: () => void) {
    this.server.listen({
      host: this.config.bind,
      port: this.config.port,
      exclusive: true,
      backlog: 64,
    });
    await once(this.server, 'listening');
    this.server.on('error', failed);
  }
  async close() {
    const done = new Promise<void>((resolve) =>
      this.server.close(() => resolve()),
    );
    for (const socket of this.clients) socket.destroy();
    await done;
  }
}
