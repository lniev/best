import { randomBytes, randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import { PrismaService } from '../../../../src/database/prisma.service.js';
import { AuthSessionLifecycle } from '../../../../src/modules/auth/auth-session-lifecycle.js';

describe('AuthSessionLifecycle', () => {
  const login = { userId: 1, sessionId: randomUUID() };
  const findFirst = vi.fn();
  const jwt = new JwtService({
    secret: randomBytes(32),
    verifyOptions: { algorithms: ['HS256'] },
  });
  let lifecycle: AuthSessionLifecycle;
  const claims = { sub: '1', sid: login.sessionId };
  function request(token: string, sub = '1') {
    return {
      user: { sub },
      headers: {
        authorization: 'Bearer ' + token,
        'x-session-id': login.sessionId,
      },
      body: login,
    } as unknown as Request;
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    findFirst.mockResolvedValue({ expiresAt: new Date(Date.now() + 5000) });
    const module = await Test.createTestingModule({
      providers: [
        AuthSessionLifecycle,
        { provide: PrismaService, useValue: { authSession: { findFirst } } },
        { provide: JwtService, useValue: jwt },
      ],
    }).compile();
    lifecycle = module.get(AuthSessionLifecycle);
  });

  afterEach(() => {
    lifecycle.onModuleDestroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    findFirst.mockReset();
  });

  it('checks signature, expiry, subject, sid and guard projection before any session lookup', async () => {
    for (const req of [
      request(jwt.sign({ sub: '1' }, { expiresIn: 900 })),
      request(jwt.sign({ ...claims, sid: 'invalid' }, { expiresIn: 900 })),
      request(
        jwt.sign({ ...claims, sub: '2147483648' }, { expiresIn: 900 }),
        '2147483648',
      ),
      request(jwt.sign(claims, { expiresIn: -1 })),
      request(jwt.sign(claims)),
      request(jwt.sign(claims, { expiresIn: 900, secret: randomBytes(32) })),
      request(jwt.sign(claims, { expiresIn: 900 }), '2'),
    ])
      expect(await lifecycle.current(req)).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
    const req = request(jwt.sign(claims, { expiresIn: 900 }));
    const result = await lifecycle.current(req);
    expect(result).toEqual(login);
    expect(Object.isFrozen(result)).toBe(true);
    expect(findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        id: login.sessionId,
        userId: 1,
        revokedAt: null,
        user: { isActive: true },
        expiresAt: { gt: new Date() },
      },
      select: { expiresAt: true },
    });
    findFirst.mockResolvedValueOnce(null);
    expect(await lifecycle.current(req)).toBeNull();
  });

  it('does not accept a late active row after revocation or cancellation', async () => {
    const pending = lifecycle.active(login);
    await lifecycle.invalidate(login);
    expect(await pending).toBe(false);
    const parent = new AbortController();
    const checking = lifecycle.active(login, parent.signal);
    parent.abort();
    expect(await checking).toBe(false);
    expect(await lifecycle.active(login, parent.signal)).toBe(false);
    expect(findFirst).toHaveBeenCalledTimes(2);
  });

  it('invalidates matching work immediately, awaits cleanup and isolates listener failures', async () => {
    const log = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const parent = new AbortController();
    const a = lifecycle.watch(login, parent.signal);
    const b = lifecycle.watch(
      { ...login, sessionId: randomUUID() },
      parent.signal,
    );
    const c = lifecycle.watch({ ...login, userId: 2 }, parent.signal);
    const detached = vi.fn();
    lifecycle.onInvalidated(detached)();
    lifecycle.onInvalidated(() => {
      throw new Error('private');
    });
    const cleanup = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    lifecycle.onInvalidated(cleanup);
    let done = false;
    const revoked = lifecycle.invalidate(login).then(() => {
      done = true;
    });
    expect(a.aborted).toBe(true);
    expect(b.aborted || c.aborted).toBe(false);
    expect(cleanup).toHaveBeenCalledExactlyOnceWith(login);
    expect(log).toHaveBeenCalledExactlyOnceWith(
      'Session invalidation listener failed',
    );
    expect(detached).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(49);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await revoked;
    parent.abort();
    expect(b.aborted && c.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels at absolute expiry even during another pending query', async () => {
    findFirst
      .mockResolvedValueOnce({ expiresAt: new Date(Date.now() + 2500) })
      .mockReturnValueOnce(new Promise(() => {}));
    const signal = lifecycle.watch(login, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2499);
    expect(signal.aborted).toBe(false);
    expect(findFirst).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['disabled', 'error', 'timeout'])(
    'fails closed on %s during a bound operation',
    async (mode) => {
      findFirst.mockResolvedValueOnce({
        expiresAt: new Date(Date.now() + 10000),
      });
      if (mode === 'disabled') findFirst.mockResolvedValueOnce(null);
      else if (mode === 'error')
        findFirst.mockRejectedValueOnce(new Error('unavailable'));
      else findFirst.mockReturnValueOnce(new Promise(() => {}));
      const revoked = vi.fn();
      lifecycle.onInvalidated(revoked);
      const signal = lifecycle.watch(login, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(1999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(2001);
      expect(signal.aborted).toBe(true);
      expect(revoked).toHaveBeenCalledExactlyOnceWith(login);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('stops checks without revoking other work on parent abort or shutdown', async () => {
    const revoked = vi.fn();
    lifecycle.onInvalidated(revoked);
    const parent = new AbortController();
    const a = lifecycle.watch(login, parent.signal);
    const b = lifecycle.watch(login, new AbortController().signal);
    parent.abort();
    expect(a.aborted).toBe(true);
    expect(b.aborted).toBe(false);
    expect(lifecycle.watch(login, parent.signal).aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    lifecycle.onModuleDestroy();
    expect(b.aborted).toBe(true);
    expect(findFirst).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(revoked).not.toHaveBeenCalled();
  });
});
