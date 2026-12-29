import {
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto';
import { Duplex, PassThrough } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import { afterEach, expect, it, vi } from 'vitest';
import {
  digest,
  receive,
} from '../../../../../../src/modules/agent/mcp/device/channel.js';
import { Reservation } from '../../../../../../src/modules/agent/mcp/device/turn.js';
import { fixture } from './device.fixture.js';

const hooks = { waiting: () => {}, running: async () => {} };
const endpoint = 'tls://localhost:4444';
const devices = new Set<ReturnType<typeof fixture>['hub']>();
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all([...devices].map((hub) => hub.close()));
  devices.clear();
});

function client() {
  const setup = fixture(endpoint);
  const { hub, login } = setup;
  devices.add(hub);
  const keys = generateKeyPairSync('ed25519');
  const der = keys.publicKey.export({ format: 'der', type: 'spki' });
  const keyHash = digest(der);
  const credential = 't'.repeat(43);
  async function open(deviceId: string | null = null) {
    const output = new PassThrough();
    const exporter = randomBytes(32);
    const peer = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        output.write(chunk);
        callback();
      },
    });
    const closed = new Promise<void>((resolve) => peer.once('close', resolve));
    const socket = Object.assign(peer, {
      encrypted: true,
      alpnProtocol: 'best-mcp/2',
      getProtocol: () => 'TLSv1.3',
      exportKeyingMaterial: () => exporter,
    });
    hub.accept(socket as unknown as TLSSocket);
    const input = receive(output as unknown as TLSSocket);
    const next = async () => (await input.next()).value as unknown[];
    const send = (...args: unknown[]) =>
      peer.push(Buffer.from(JSON.stringify(args) + '\n'));
    send('hello', credential, der.toString('base64'), deviceId, 2, 0);
    const challenge = await next();
    const bytes = Buffer.from(
      JSON.stringify([
        'best-mcp/2',
        endpoint,
        exporter.toString('base64'),
        digest(credential),
        keyHash,
        2,
        0,
        ...challenge,
      ]),
    );
    const proof = sign(null, bytes, keys.privateKey).toString('base64');
    return { next, send, proof, closed };
  }
  async function ready() {
    hub.approvePair(login, keyHash);
    const channel = await open();
    channel.send('proof', channel.proof);
    expect((await channel.next())[0]).toBe('lease');
    channel.send('publish', 'Local', setup.publication);
    expect((await channel.next())[0]).toBe('published');
    channel.send('enable', [setup.toolId]);
    expect((await channel.next())[0]).toBe('ready');
    const { conversationId, clientMessageId, body, destination } =
      setup.message;
    channel.send('prepare', [
      conversationId,
      clientMessageId,
      digest(body),
      destination,
      { toolIds: [setup.toolId] },
    ]);
    const [, proof] = await channel.next();
    const claim = (who = login, message = setup.message) =>
      hub.claim(
        who,
        String(proof),
        message,
        setup.request.assistantId,
        new AbortController().signal,
      );
    return { ...channel, proof, claim };
  }
  return { ...setup, open, keyHash, ready };
}

it('never arms a release timer for a malformed preflight', () => {
  vi.useFakeTimers();
  try {
    const release = vi.fn();
    expect(
      () =>
        new Reservation(
          [],
          { userId: 1, sessionId: randomUUID() },
          {} as ConstructorParameters<typeof Reservation>[2],
          async () => {},
          () => {},
          release,
        ),
    ).toThrow();
    vi.advanceTimersByTime(16_000);
    expect(release).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('requires independent approval even with a valid login and device signature', async () => {
  const c = client();
  const p = await c.open();
  p.send('proof', p.proof);
  await p.closed;
  expect(c.state.device).toBeNull();
});
it('rejects an expired independent grant and an expired challenge', async () => {
  const c = client();
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  c.hub.approvePair(c.login, c.keyHash);
  clock.mockReturnValue(now + 60_001);
  const expired = await c.open();
  expired.send('proof', expired.proof);
  await expired.closed;
  c.hub.approvePair(c.login, c.keyHash);
  const fresh = await c.open();
  clock.mockReturnValue(now + 70_002);
  fresh.send('proof', fresh.proof);
  await fresh.closed;
  expect(c.state.device).toBeNull();
});
it('rejects replay of a signature from a different TLS channel', async () => {
  const c = client();
  c.hub.approvePair(c.login, c.keyHash);
  const a = await c.open();
  const b = await c.open();
  b.send('proof', a.proof);
  await b.closed;
  expect(c.state.device).toBeNull();
  a.send('proof', a.proof);
  expect((await a.next())[0]).toBe('lease');
});
it.each([
  'user',
  'session',
  'conversation',
  'client',
  'bytes',
  'model',
  'expired',
])('consumes the message proof on a %s mismatch', async (kind) => {
  const c = client();
  const p = await c.ready();
  const login = { ...c.login },
    message = { ...c.message };
  if (kind === 'user') login.userId++;
  if (kind === 'session') login.sessionId = randomUUID();
  if (kind === 'conversation') message.conversationId = randomUUID();
  if (kind === 'client') message.clientMessageId = randomUUID();
  if (kind === 'bytes') message.body = Buffer.from('other');
  if (kind === 'model') message.destination = 'different';
  if (kind === 'expired')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 15_001);
  await expect(p.claim(login, message)).rejects.toThrow('unavailable');
  await expect(p.claim()).rejects.toThrow('unavailable');
});
it('binds one assistant, cancels only that call, ignores late results and rejects a stale grant', async () => {
  const c = client(),
    p = await c.ready(),
    turn = await p.claim();
  expect(await p.next()).toEqual(['bind', p.proof, c.request.assistantId]);
  await expect(p.claim()).rejects.toThrow();
  const abort = new AbortController();
  const allow = async () => true;
  expect(
    await turn.invokeWithApproval(
      { ...c.request, assistantId: randomUUID() },
      abort.signal,
      allow,
      hooks,
    ),
  ).toMatchObject({ reason: 'denied' });
  const run = turn.invokeWithApproval(c.request, abort.signal, allow, hooks);
  const first = await p.next();
  expect(first).toEqual([
    'invoke',
    p.proof,
    c.request,
    expect.any(Number),
    expect.any(String),
  ]);
  abort.abort();
  expect(await run).toEqual({ callId: c.request.callId, reason: 'cancelled' });
  expect(await p.next()).toEqual([
    'cancel',
    p.proof,
    { callId: c.request.callId },
  ]);
  p.send('reply', p.proof, [
    first[4],
    { callId: c.request.callId, output: { cm: 125 } },
  ]);
  expect(
    await turn.invokeWithApproval(c.request, turn.signal, allow, hooks),
  ).toMatchObject({
    reason: 'denied',
  });
  const fresh = { ...c.request, callId: randomUUID() };
  const second = turn.invokeWithApproval(fresh, turn.signal, allow, hooks);
  const packet = await p.next();
  expect(packet).toEqual([
    'invoke',
    p.proof,
    fresh,
    expect.any(Number),
    expect.any(String),
  ]);
  c.state.bindingKey = 'd'.repeat(64);
  for (const step of ['wait', 'resume', 'approved'])
    p.send('stage', p.proof, [
      fresh.callId,
      packet[4],
      'invoke',
      step,
      Date.now(),
    ]);
  expect(await second).toMatchObject({ reason: 'denied' });
  turn.close();
  expect(turn.signal.aborted).toBe(true);
});
it('honors cancellation even if a policy check does not return', async () => {
  const c = client(),
    p = await c.ready(),
    turn = await p.claim();
  const abort = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => (started = resolve));
  const run = turn.invokeWithApproval(
    c.request,
    abort.signal,
    async () => {
      started();
      return new Promise<boolean>(() => {});
    },
    hooks,
  );
  await ready;
  abort.abort();
  expect(await run).toEqual({ callId: c.request.callId, reason: 'cancelled' });
  turn.close();
  expect((await p.next())[0]).toBe('bind');
  expect((await p.next())[0]).toBe('end');
});
it('expires the lease even when the transport remains open', async () => {
  const c = client(),
    p = await c.ready(),
    turn = await p.claim();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 901_000);
  expect(await turn.resolve(c.toolId, turn.signal)).toBeNull();
  expect(turn.signal.aborted).toBe(true);
});
it('refuses a fabricated local command and invalidates the lease', async () => {
  const c = client(),
    p = await c.ready();
  p.send('publish', 'Other', { ...c.publication, command: 'forbidden' });
  await p.closed;
  await expect(p.claim()).rejects.toThrow();
  expect(c.state.published).toBe(1);
});
it('never accepts a web claim and drops access immediately on logout or device revocation', async () => {
  const c = client(),
    p = await c.ready();
  await expect(
    c.hub.claim(
      c.login,
      randomUUID(),
      c.message,
      c.request.assistantId,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  const turn = await p.claim();
  const device = c.state.device!;
  await expect(
    c.hub.revoke({ ...c.login, userId: 99 }, device.deviceId),
  ).rejects.toThrow();
  expect(turn.signal.aborted).toBe(false);
  await c.hub.logout(c.login);
  expect(turn.signal.aborted).toBe(true);
  expect(c.state.rotations).toBe(1);
  await c.hub.revoke(c.login, device.deviceId);
  expect(c.state.device).toBeNull();
});

it('keeps legacy invocation disabled even after a real claim', async () => {
  const c = client(),
    p = await c.ready(),
    turn = await p.claim();
  expect(await turn.invoke(c.request, turn.signal, async () => true)).toEqual({
    callId: c.request.callId,
    reason: 'unavailable',
  });
  expect(
    await turn.invokeWithApproval(
      c.request,
      turn.signal,
      async () => true,
      {} as typeof hooks,
    ),
  ).toMatchObject({ reason: 'unavailable' });
  turn.close();
  expect((await p.next())[0]).toBe('bind');
  expect((await p.next())[0]).toBe('end');
});
it('closes the authenticated channel on a repeated approval status', async () => {
  const c = client(),
    p = await c.ready(),
    turn = await p.claim();
  await p.next();
  const running = vi.fn(async () => {});
  const waiting = vi.fn();
  const run = turn.invokeWithApproval(
    c.request,
    turn.signal,
    async () => true,
    { running, waiting },
  );
  const frame = await p.next();
  for (let i = 0; i < 2; i++)
    p.send('stage', p.proof, [
      c.request.callId,
      frame[4],
      'invoke',
      'wait',
      Date.now(),
    ]);
  await p.closed;
  expect(await run).toMatchObject({ reason: 'cancelled' });
  expect(waiting.mock.calls).toEqual([
    ['invoke', true],
    ['invoke', false],
  ]);
  expect(running).not.toHaveBeenCalled();
});
