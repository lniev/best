import { createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import type { TLSSocket } from 'node:tls';
import { z } from 'zod';
import type { DeviceBinding } from '../catalog/index.js';
import {
  digest,
  hash,
  id,
  loginSchema,
  receive,
  requireDevice,
  sameLogin,
  send,
  ticket,
  type DeviceMessage,
  type Login,
} from './channel.js';
import {
  Directory,
  type DeviceCatalog,
  type DeviceTrust,
} from './directory.js';
import { Reservation, type DeviceTurn } from './turn.js';

export type { DeviceMessage, Login, DeviceCatalog, DeviceTrust, DeviceTurn };

const hello = z.tuple([
  z.literal('hello'),
  ticket,
  z.string().length(60),
  id.nullable(),
  z.int().positive(),
  z.int().nonnegative(),
]);
const signature = z.tuple([z.literal('proof'), z.string().length(88)]);
const binding = z.strictObject({
  deviceId: id,
  generation: z.int().positive(),
  keyHash: hash,
});
function pairKey(login: Login, keyHash: string) {
  const { userId, sessionId } = loginSchema.parse(login);
  return JSON.stringify([userId, sessionId, hash.parse(keyHash)]);
}

type Peer = {
  login?: Login;
  device?: DeviceBinding;
  stop: () => void;
  done: Promise<void>;
};

export class DeviceHub {
  private permits = new Map<string, { login: Login; expires: number }>();
  private peers = new Set<Peer>();
  private claims = new Map<string, Reservation>();
  private closed = false;
  constructor(
    private readonly endpoint: string,
    private readonly catalog: DeviceCatalog,
    private readonly trust: DeviceTrust,
  ) {
    const url = new URL(endpoint);
    requireDevice(
      endpoint === 'tls://' + url.host &&
        url.protocol === 'tls:' &&
        url.port &&
        url.hostname &&
        !url.username &&
        !url.password,
    );
  }

  // Trusted out-of-band confirmation only. No packet on this channel can grant it.
  approvePair(login: Login, keyHash: string) {
    const now = Date.now();
    for (const [key, { expires }] of this.permits)
      if (now >= expires) this.permits.delete(key);
    requireDevice(!this.closed && this.permits.size < 1024);
    this.permits.set(pairKey(login, keyHash), {
      login: loginSchema.parse(login),
      expires: now + 60_000,
    });
  }

  accept(socket: TLSSocket) {
    if (this.closed || this.peers.size >= 1024) {
      socket.destroy();
      return;
    }
    const controller = new AbortController();
    const stop = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      socket.destroy();
    };
    socket.on('error', stop).once('close', stop).once('end', stop);
    const peer: Peer = { stop, done: Promise.resolve() };
    this.peers.add(peer);
    peer.done = this.serve(socket, peer, controller.signal).finally(() => {
      stop();
      this.peers.delete(peer);
    });
    // Network errors have no public diagnostic payload. Explicit teardown
    // awaits done and can report a failed persistent rotation to the owner.
    void peer.done.catch(() => {});
  }

  private async serve(socket: TLSSocket, peer: Peer, signal: AbortSignal) {
    let timer = setTimeout(peer.stop, 15_000);
    let heartbeat: NodeJS.Timeout | undefined;
    let reservation: Reservation | undefined;
    const write = (...packet: unknown[]) => {
      try {
        send(socket, ...packet);
      } catch {
        peer.stop();
      }
    };
    signal.addEventListener('abort', () => reservation?.close(), {
      once: true,
    });
    try {
      requireDevice(
        socket.encrypted &&
          socket.alpnProtocol === 'best-mcp/2' &&
          socket.getProtocol() === 'TLSv1.3',
      );
      const input = receive(socket);
      const [, credential, spki, existing, windowId, frameId] = hello.parse(
        (await input.next()).value,
      );
      const key = createPublicKey({
        key: Buffer.from(spki, 'base64'),
        format: 'der',
        type: 'spki',
      });
      const der = key.export({ format: 'der', type: 'spki' });
      requireDevice(
        key.asymmetricKeyType === 'ed25519' && der.toString('base64') === spki,
      );
      const keyHash = digest(der);
      const login = Object.freeze(
        loginSchema.parse(await this.trust.authenticate(credential, signal)),
      );
      peer.login = login;
      const active = async () => {
        requireDevice(
          !signal.aborted &&
            (await this.trust.active(login, signal)) === true &&
            !signal.aborted,
        );
      };
      await active();
      const { userId, sessionId } = login;
      const deviceId = existing ?? randomUUID();
      const prior = existing
        ? binding.parse(await this.trust.lookup(userId, deviceId, signal))
        : null;
      if (prior)
        requireDevice(prior.deviceId === deviceId && prior.keyHash === keyHash);
      const challenge = [
        'challenge',
        randomBytes(32).toString('base64url'),
        userId,
        sessionId,
        deviceId,
        prior?.generation ?? 0,
        Date.now() + 10_000,
      ];
      const exporter = socket
        .exportKeyingMaterial(32, 'EXPORTER-Best-Device-v1', Buffer.alloc(0))
        .toString('base64');
      const bytes = Buffer.from(
        JSON.stringify([
          'best-mcp/2',
          this.endpoint,
          exporter,
          digest(credential),
          keyHash,
          windowId,
          frameId,
          ...challenge,
        ]),
      );
      send(socket, ...challenge);
      const [, proof] = signature.parse((await input.next()).value);
      requireDevice(verify(null, bytes, key, Buffer.from(proof, 'base64')));
      await active();
      requireDevice(Date.now() < Number(challenge[6]));
      if (!prior) {
        const permit = pairKey(login, keyHash);
        requireDevice((this.permits.get(permit)?.expires ?? 0) > Date.now());
        this.permits.delete(permit);
      }
      const device = Object.freeze(
        binding.parse(
          prior
            ? await this.catalog.rotateDevice(userId, prior, signal)
            : await this.catalog.bindDevice(userId, deviceId, keyHash, signal),
        ),
      );
      requireDevice(
        device.deviceId === deviceId &&
          device.keyHash === keyHash &&
          device.generation === (prior?.generation ?? 0) + 1,
      );
      peer.device = device;
      for (const other of this.peers)
        if (
          other !== peer &&
          other.device?.deviceId === deviceId &&
          other.device.generation < device.generation
        )
          other.stop();
      const expiresAt = Date.now() + 15 * 60_000;
      const check = async () => {
        try {
          await active();
          const row = await this.trust.lookup(userId, deviceId, signal);
          requireDevice(
            !signal.aborted &&
              Date.now() < expiresAt &&
              row?.deviceId === deviceId &&
              row.keyHash === keyHash &&
              row.generation === device.generation,
          );
        } catch {
          peer.stop();
          throw new Error('unavailable');
        }
      };
      await check();
      clearTimeout(timer);
      timer = setTimeout(peer.stop, Math.max(0, expiresAt - Date.now()));
      const local = new Directory(
        this.catalog,
        this.trust,
        Object.freeze({ userId, device }),
        check,
        signal,
      );
      send(socket, 'lease', randomUUID(), device.generation, expiresAt);
      let ping: string | undefined;
      heartbeat = setInterval(() => {
        if (ping) {
          peer.stop();
          return;
        }
        ping = randomUUID();
        write('ping', ping);
      }, 8_000);
      for await (const packet of input) {
        const [kind, a, b] = packet;
        requireDevice(!signal.aborted && packet.length <= 3);
        if (kind === 'pong' && ping && a === ping && packet.length === 2) {
          await check();
          ping = undefined;
        } else if (kind === 'publish' && packet.length === 3) {
          send(socket, 'published', await local.publish(a, b));
        } else if (kind === 'enable' && packet.length === 2) {
          send(socket, 'ready', ...(await local.enable(a)));
        } else if (kind === 'prepare' && !reservation && packet.length === 2) {
          await check();
          const next: Reservation = new Reservation(
            a,
            login,
            local,
            check,
            write,
            () => {
              this.claims.delete(next.proof);
              reservation = undefined;
              if (!signal.aborted) write('end', next.proof);
            },
          );
          this.claims.set(next.proof, next);
          reservation = next;
          send(socket, 'prepared', next.proof);
        } else if (
          kind === 'finish' &&
          packet.length === 2 &&
          ticket.safeParse(a).success
        ) {
          if (reservation && reservation.proof === a) reservation.close();
        } else if (
          (kind === 'reply' || kind === 'stage') &&
          packet.length === 3 &&
          ticket.safeParse(a).success
        ) {
          if (reservation && reservation.proof === a)
            reservation.accept(kind, b);
        } else throw new Error('unavailable');
      }
    } catch {
      peer.stop();
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      peer.stop();
      if (peer.device && peer.login) {
        const { device, login } = peer;
        const row = await this.trust.lookup(
          login.userId,
          device.deviceId,
          AbortSignal.timeout(5000),
        );
        if (
          row?.generation === device.generation &&
          row.keyHash === device.keyHash
        ) {
          await this.catalog.rotateDevice(
            login.userId,
            device,
            AbortSignal.timeout(5000),
          );
        }
      }
    }
  }

  async claim(
    login: Login,
    proof: string,
    message: DeviceMessage,
    assistantId: string,
    signal: AbortSignal,
  ): Promise<DeviceTurn> {
    loginSchema.parse(login);
    const next = this.claims.get(proof);
    requireDevice(next);
    this.claims.delete(proof);
    return next.claim(login, message, assistantId, signal);
  }

  async logout(login: Login) {
    loginSchema.parse(login);
    for (const [key, permit] of this.permits)
      if (sameLogin(permit.login, login)) this.permits.delete(key);
    const matching = [...this.peers].filter(
      (peer) => peer.login && sameLogin(login, peer.login),
    );
    for (const peer of matching) peer.stop();
    await Promise.all(matching.map((peer) => peer.done));
  }

  async revoke(login: Login, deviceId: string) {
    const signal = AbortSignal.timeout(5000);
    const account = loginSchema.parse(login);
    id.parse(deviceId);
    requireDevice((await this.trust.active(account, signal)) === true);
    const match = () =>
      [...this.peers].filter(
        (p) =>
          p.login?.userId === account.userId && p.device?.deviceId === deviceId,
      );
    const peers = match();
    for (const peer of peers) peer.stop();
    await Promise.allSettled(peers.map((peer) => peer.done));
    const device = await this.trust.lookup(account.userId, deviceId, signal);
    requireDevice(
      device?.deviceId === deviceId &&
        (await this.trust.active(account, signal)) === true &&
        !signal.aborted,
    );
    await this.catalog.unbindDevice(account.userId, device, signal);
    for (const peer of match()) peer.stop();
  }

  async close() {
    this.closed = true;
    this.permits.clear();
    for (const peer of this.peers) peer.stop();
    await Promise.all([...this.peers].map((peer) => peer.done));
  }
}

export { DeviceSessions } from './sessions.js';

export type { DeviceApprovalHooks } from './approval.js';
