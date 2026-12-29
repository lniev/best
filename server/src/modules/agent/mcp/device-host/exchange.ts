import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { z } from 'zod';
import type { PrismaService } from '../../../../database/prisma.service.js';
import type {
  AuthLogin,
  AuthSessionLifecycle,
} from '../../../auth/auth-session-lifecycle.js';
import {
  digest,
  id,
  loginSchema,
  requireDevice,
  sameLogin,
  ticket,
} from '../device/channel.js';
import { DeviceSessions, type DeviceHub } from '../device/index.js';

const inputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('challenge'),
    action: z.enum(['pair', 'connect', 'revoke']),
    deviceId: id.nullable(),
    publicKey: z.string().length(60),
  }),
  z.strictObject({
    kind: z.literal('confirm'),
    nonce: ticket,
    signature: z.string().length(88),
  }),
]);
type Start = Extract<z.infer<typeof inputSchema>, { kind: 'challenge' }>;
export type Challenge = AuthLogin &
  Readonly<{ kind: 'challenge'; nonce: string; expiresAt: number }>;
export type Result = Readonly<
  { kind: 'ticket'; ticket: string } | { kind: 'revoked' }
>;
type Intent = Start & { keyHash: string; login: AuthLogin; expiresAt: number };

function deviceKey(spki: string) {
  const key = createPublicKey({
    key: Buffer.from(spki, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const der = key.export({ format: 'der', type: 'spki' });
  requireDevice(
    key.asymmetricKeyType === 'ed25519' && spki === der.toString('base64'),
  );
  return { key, keyHash: digest(der) };
}

export class DeviceExchange {
  readonly sessions: DeviceSessions;
  private readonly pending = new Map<string, Intent>();
  private readonly issued = new Map<string, Intent>();
  private readonly blocked = new Set<string>();
  private readonly channels = new Map<AbortController, string>();
  private readonly registering = new Set<string>();
  private readonly lifetime = new AbortController();

  constructor(
    private readonly db: PrismaService,
    private readonly lifecycle: AuthSessionLifecycle,
    private readonly endpoint: string,
    private readonly trusted: ReadonlyMap<string, number>,
  ) {
    this.sessions = new DeviceSessions(db);
  }

  discard(login: AuthLogin) {
    this.sessions.discard(login);
    for (const map of [this.pending, this.issued])
      for (const [key, record] of map)
        if (sameLogin(login, record.login)) map.delete(key);
  }

  close() {
    this.lifetime.abort();
    for (const controller of this.channels.keys()) controller.abort();
    this.pending.clear();
    this.issued.clear();
  }

  // Track even a handshake that X2 has not yet associated with a device ID.
  // Revocation must cut off these sockets even if the durable write fails.
  track(keyHash: string, controller: AbortController) {
    this.lifetime.signal.throwIfAborted();
    requireDevice(!controller.signal.aborted && !this.blocked.has(keyHash));
    this.channels.set(controller, keyHash);
    controller.signal.addEventListener(
      'abort',
      () => this.channels.delete(controller),
      { once: true },
    );
  }

  // N has a UUID primary key, but no keyHash uniqueness constraint. Check even
  // revoked rows under a per-key lock, held through the actual N transaction.
  async bind<T>(
    userId: number,
    keyHash: string,
    signal: AbortSignal | undefined,
    write: () => Promise<T>,
  ) {
    requireDevice(
      this.trusted.get(keyHash) === userId && !this.registering.has(keyHash),
    );
    this.registering.add(keyHash);
    try {
      await this.unused(keyHash);
      signal?.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      return await write();
    } finally {
      this.registering.delete(keyHash);
    }
  }
  private async unused(keyHash: string) {
    const existing = await this.db.mcpDevice.findFirst({
      where: { keyHash },
      select: { id: true },
    });
    requireDevice(!existing && !this.blocked.has(keyHash));
  }

  // Consume before handing the same canonical hello bytes to X2. The X2
  // one-time ticket alone does not constrain the key or pair/connect intent.
  consume(credential: string, spki: string, deviceId: string | null) {
    const key = digest(credential);
    const record = this.issued.get(key);
    this.issued.delete(key);
    requireDevice(
      record &&
        record.publicKey === spki &&
        deviceId === record.deviceId &&
        !this.blocked.has(record.keyHash) &&
        Date.now() < record.expiresAt,
    );
    return record;
  }

  async exchange(
    hub: DeviceHub,
    authenticated: AuthLogin,
    raw: unknown,
    parent: AbortSignal,
  ): Promise<Challenge | Result> {
    const login = Object.freeze(loginSchema.parse(authenticated));
    const input = inputSchema.parse(raw);
    const stop = new AbortController();
    const signal = AbortSignal.any([
      parent,
      this.lifetime.signal,
      stop.signal,
      AbortSignal.timeout(5000),
    ]);
    const detach = this.lifecycle.onInvalidated((other) => {
      if (sameLogin(login, other)) stop.abort();
    });
    try {
      signal.throwIfAborted();
      for (const map of [this.pending, this.issued])
        for (const [key, record] of map)
          if (record.expiresAt <= Date.now()) map.delete(key);
      if (input.kind === 'challenge') {
        requireDevice((input.action === 'pair') === (input.deviceId === null));
        const { keyHash } = deviceKey(input.publicKey);
        requireDevice(
          this.trusted.get(keyHash) === login.userId &&
            (input.action === 'revoke' || !this.blocked.has(keyHash)),
        );
        requireDevice(await this.lifecycle.active(login, signal));
        signal.throwIfAborted();
        requireDevice(this.pending.size < 1024);
        const nonce = randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + 30_000;
        this.pending.set(nonce, { ...input, keyHash, login, expiresAt });
        return { kind: 'challenge', ...login, nonce, expiresAt };
      }
      const { nonce, signature } = input;
      const prior = this.pending.get(nonce);
      this.pending.delete(nonce);
      requireDevice(
        prior && sameLogin(login, prior.login) && Date.now() < prior.expiresAt,
      );
      const { action, deviceId, publicKey, keyHash, expiresAt } = prior;
      const proof = Buffer.from(signature, 'base64');
      const bytes = Buffer.from(
        JSON.stringify([
          'best-device-session/1',
          this.endpoint,
          action,
          deviceId,
          publicKey,
          login.userId,
          login.sessionId,
          nonce,
          expiresAt,
        ]),
      );
      requireDevice(
        proof.length === 64 &&
          proof.toString('base64') === signature &&
          verify(null, bytes, deviceKey(publicKey).key, proof),
      );
      requireDevice(await this.lifecycle.active(login, signal));
      if (deviceId === null) await this.unused(keyHash);
      else
        requireDevice(
          (await this.sessions.lookup(login.userId, deviceId, signal))
            ?.keyHash === keyHash,
        );
      signal.throwIfAborted();
      requireDevice(Date.now() < expiresAt);
      if (action === 'revoke') {
        requireDevice(deviceId);
        this.blocked.add(keyHash);
        for (const [controller, hash] of this.channels)
          if (hash === keyHash) controller.abort();
        await hub.revoke(login, deviceId);
        return { kind: 'revoked' };
      }
      const credential = await this.sessions.issue(login, signal);
      signal.throwIfAborted();
      requireDevice(!this.blocked.has(keyHash) && Date.now() < expiresAt);
      this.issued.set(digest(credential), {
        ...prior,
        expiresAt: Date.now() + 15_000,
      });
      return { kind: 'ticket', ticket: credential };
    } finally {
      detach();
    }
  }
}
