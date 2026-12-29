import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../../../../../src/database/prisma.service.js';
import type { AuthSessionLifecycle } from '../../../../../../src/modules/auth/auth-session-lifecycle.js';
import { digest } from '../../../../../../src/modules/agent/mcp/device/channel.js';
import { DeviceExchange } from '../../../../../../src/modules/agent/mcp/device-host/exchange.js';
import { fixture } from '../device/device.fixture.js';

const endpoint = 'tls://localhost:9443';
function keys() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return {
    publicKey: der.toString('base64'),
    keyHash: digest(der),
    privateKey,
  };
}
function setup() {
  const { hub, login } = fixture(endpoint);
  const { publicKey, keyHash, privateKey } = keys();
  const { userId, sessionId } = login;
  const deviceId = randomUUID();
  const stored = { id: deviceId, keyHash, generation: 1 };
  const active = vi.fn(async () => true);
  const findFirst = vi.fn(async (): Promise<typeof stored | null> => null);
  const db = {
    authSession: {
      findFirst: async () => ({
        id: sessionId,
        userId,
        expiresAt: new Date(Date.now() + 60000),
      }),
    },
    mcpDevice: { findFirst },
  } as unknown as PrismaService;
  const life = {
    active,
    onInvalidated: () => () => {},
  } as unknown as AuthSessionLifecycle;
  const exchange = new DeviceExchange(
    db,
    life,
    endpoint,
    new Map([[keyHash, userId]]),
  );
  const signal = new AbortController().signal;
  const start = {
    kind: 'challenge',
    action: 'pair',
    deviceId: null,
    publicKey,
  };
  const run = (input: unknown, as = login) =>
    exchange.exchange(hub, as, input, signal);
  async function challenge(action = 'pair', target: string | null = null) {
    const answer = await run({ ...start, action, deviceId: target });
    if (answer.kind !== 'challenge') throw new Error();
    const { nonce, expiresAt } = answer;
    const bytes = Buffer.from(
      JSON.stringify([
        'best-device-session/1',
        endpoint,
        action,
        target,
        publicKey,
        userId,
        sessionId,
        nonce,
        expiresAt,
      ]),
    );
    return {
      kind: 'confirm',
      nonce,
      signature: sign(null, bytes, privateKey).toString('base64'),
    };
  }
  async function issue() {
    const answer = await run(await challenge());
    if (answer.kind !== 'ticket') throw new Error();
    return answer.ticket;
  }
  return {
    hub,
    login,
    publicKey,
    keyHash,
    stored,
    signal,
    run,
    challenge,
    issue,
    exchange,
    start,
    active,
    findFirst,
  };
}
afterEach(() => {
  vi.useRealTimers();
});

it('requires an independently pinned user and key even with an authenticated login', async () => {
  const s = setup();
  await expect(
    s.run({ ...s.start, publicKey: keys().publicKey }),
  ).rejects.toThrow();
  await expect(s.run(s.start, { ...s.login, userId: 8 })).rejects.toThrow();
  await expect(s.run({ ...s.start, deviceId: randomUUID() })).rejects.toThrow();
  await expect(s.run({ ...s.start, action: 'connect' })).rejects.toThrow();
  await expect(s.run({ ...s.start, approved: true })).rejects.toThrow();
  expect(s.active).not.toHaveBeenCalled();
});
it('spends a challenge on a bad signature or a different session and never reuses a confirmation', async () => {
  const s = setup();
  const first = await s.challenge();
  const second = await s.challenge();
  await expect(
    s.run({ ...first, signature: second.signature }),
  ).rejects.toThrow();
  await expect(s.run(first)).rejects.toThrow();
  await expect(
    s.run(second, { ...s.login, sessionId: randomUUID() }),
  ).rejects.toThrow();
  await expect(s.run(second)).rejects.toThrow();
  const same = await s.challenge();
  const result = await Promise.allSettled([s.run(same), s.run(same)]);
  expect(result.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
});
it('rejects expired challenges and tickets, including expiry while verifying a session', async () => {
  vi.useFakeTimers();
  const s = setup();
  const old = await s.challenge();
  vi.advanceTimersByTime(30000);
  await expect(s.run(old)).rejects.toThrow();
  const late = await s.challenge();
  s.active.mockImplementationOnce(async () => {
    vi.advanceTimersByTime(30001);
    return true;
  });
  await expect(s.run(late)).rejects.toThrow();
  const token = await s.issue();
  vi.advanceTimersByTime(15000);
  expect(() => s.exchange.consume(token, s.publicKey, null)).toThrow();
});
it('rejects key and operation substitution, consuming the native ticket on failure', async () => {
  const s = setup();
  for (const [spki, deviceId] of [
    [keys().publicKey, null],
    [s.publicKey, randomUUID()],
  ] as const) {
    const token = await s.issue();
    expect(() => s.exchange.consume(token, spki, deviceId)).toThrow();
    expect(() => s.exchange.consume(token, s.publicKey, null)).toThrow();
  }
  const token = await s.issue();
  expect(s.exchange.consume(token, s.publicKey, null)).toMatchObject({
    login: s.login,
    action: 'pair',
  });
  expect(() => s.exchange.consume(token, s.publicKey, null)).toThrow();
  expect(await s.exchange.sessions.authenticate(token, s.signal)).toEqual(
    s.login,
  );
});
it('removes only the invalidated login and denies confirmation after account disable', async () => {
  const s = setup();
  const token = await s.issue();
  const pending = await s.challenge();
  s.exchange.discard({ ...s.login, sessionId: randomUUID() });
  expect(s.exchange.consume(token, s.publicKey, null)).toBeTruthy();
  const other = await s.issue();
  s.exchange.discard(s.login);
  await expect(s.run(pending)).rejects.toThrow();
  expect(() => s.exchange.consume(other, s.publicKey, null)).toThrow();
  expect(await s.exchange.sessions.authenticate(other, s.signal)).toBeNull();
  const signed = await s.challenge();
  s.active.mockResolvedValue(false);
  await expect(s.run(signed)).rejects.toThrow();
});
it('holds a per-key lock through registration and rejects retired keys', async () => {
  const s = setup();
  const write = vi.fn(async () => s.stored);
  const bind = () =>
    s.exchange.bind(s.login.userId, s.keyHash, s.signal, write);
  const attempts = await Promise.allSettled([bind(), bind()]);
  expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(
    1,
  );
  s.findFirst.mockResolvedValue(s.stored);
  await expect(bind()).rejects.toThrow();
  await expect(s.issue()).rejects.toThrow();
  expect(write).toHaveBeenCalledOnce();
  expect(s.findFirst).toHaveBeenLastCalledWith({
    where: { keyHash: s.keyHash },
    select: { id: true },
  });
});
it('binds reconnect and revoke to the signed device and quarantines failed revocations', async () => {
  const s = setup();
  const missing = await s.challenge('connect', s.stored.id);
  await expect(s.run(missing)).rejects.toThrow();
  s.findFirst.mockResolvedValue({ ...s.stored, keyHash: keys().keyHash });
  await expect(
    s.run(await s.challenge('revoke', s.stored.id)),
  ).rejects.toThrow();
  s.findFirst.mockResolvedValue(s.stored);
  const connected = await s.run(await s.challenge('connect', s.stored.id));
  if (connected.kind !== 'ticket') throw new Error();
  const channel = new AbortController();
  const other = new AbortController();
  s.exchange.track(s.keyHash, channel);
  s.exchange.track(keys().keyHash, other);
  const revoke = vi
    .spyOn(s.hub, 'revoke')
    .mockRejectedValueOnce(new Error())
    .mockResolvedValue(undefined);
  await expect(
    s.run(await s.challenge('revoke', s.stored.id)),
  ).rejects.toThrow();
  expect(() =>
    s.exchange.consume(connected.ticket, s.publicKey, s.stored.id),
  ).toThrow();
  expect(channel.signal.aborted).toBe(true);
  expect(other.signal.aborted).toBe(false);
  await expect(s.challenge('connect', s.stored.id)).rejects.toThrow();
  await expect(
    s.run(await s.challenge('revoke', s.stored.id)),
  ).resolves.toEqual({ kind: 'revoked' });
  expect(revoke).toHaveBeenCalledWith(s.login, s.stored.id);
  s.exchange.close();
  expect(other.signal.aborted).toBe(true);
});
it('cancels pending operations during shutdown without issuing credentials', async () => {
  const s = setup();
  const pending = await s.challenge();
  const issue = vi.spyOn(s.exchange.sessions, 'issue');
  s.exchange.close();
  await expect(s.run(pending)).rejects.toThrow();
  expect(issue).not.toHaveBeenCalled();
});
