import { createHash } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../../../src/database/prisma.service.js';
import { AuthSessionLifecycle } from '../../../../src/modules/auth/auth-session-lifecycle.js';
import { AuthSessionService } from '../../../../src/modules/auth/auth-session.service.js';

const loginTime = new Date('2026-01-01T12:00:00.000Z');
const expiresAt = new Date('2026-01-08T12:00:00.000Z');
const user = { id: 1, username: 'session-test' };

function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

describe('AuthSessionService', () => {
  const authSession = {
    create: vi.fn(),
    updateManyAndReturn: vi.fn(),
    findUnique: vi.fn(),
  };
  const id = '66e83320-4769-4c85-83b8-b6923f35f992';
  const invalidate = vi.fn();
  let service: AuthSessionService;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(loginTime);
    const module = await Test.createTestingModule({
      providers: [
        AuthSessionService,
        { provide: AuthSessionLifecycle, useValue: { invalidate } },
        { provide: PrismaService, useValue: { authSession } },
      ],
    }).compile();
    service = module.get(AuthSessionService);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('creates independent seven-day sessions and stores only digests', async () => {
    authSession.create
      .mockResolvedValueOnce({ id })
      .mockResolvedValueOnce({ id: 'other' });
    const first = await service.create(user.id);
    const second = await service.create(user.id);

    expect(first.id).toBe(id);
    expect(second.id).toBe('other');
    expect(first.refreshToken).not.toBe(second.refreshToken);
    expect(authSession.create).toHaveBeenCalledTimes(2);
    for (const session of [first, second]) {
      expect(Buffer.from(session.refreshToken, 'base64url')).toHaveLength(32);
      expect(session.expiresAt).toEqual(expiresAt);
      expect(authSession.create).toHaveBeenCalledWith({
        data: {
          userId: user.id,
          tokenHash: digest(session.refreshToken),
          expiresAt,
        },
        select: { id: true },
      });
    }
  });

  it('consumes the active digest in one conditional update without extending expiry', async () => {
    const now = new Date(expiresAt.getTime() - 1);
    vi.setSystemTime(now);
    authSession.updateManyAndReturn.mockResolvedValueOnce([
      { id, expiresAt, user },
    ]);

    const rotated = await service.rotate('original');
    assert(typeof rotated !== 'string');
    expect(rotated.id).toBe(id);
    expect(rotated.user).toEqual(user);
    expect(rotated.expiresAt).toEqual(expiresAt);
    expect(rotated.refreshToken).not.toBe('original');
    expect(Buffer.from(rotated.refreshToken, 'base64url')).toHaveLength(32);
    expect(authSession.updateManyAndReturn).toHaveBeenCalledExactlyOnceWith({
      where: {
        tokenHash: digest('original'),
        revokedAt: null,
        user: { isActive: true },
        expiresAt: { gt: now },
      },
      data: { tokenHash: digest(rotated.refreshToken) },
      select: {
        id: true,
        expiresAt: true,
        user: { select: { id: true, username: true } },
      },
    });
    expect(authSession.findUnique).not.toHaveBeenCalled();
  });

  it('reports expiry at the exact deadline only for an unrevoked, enabled session', async () => {
    vi.setSystemTime(expiresAt);
    authSession.updateManyAndReturn.mockResolvedValueOnce([]);
    authSession.findUnique.mockResolvedValueOnce({ id: 'session' });

    await expect(service.rotate('original')).resolves.toBe('expired');
    expect(authSession.findUnique).toHaveBeenCalledExactlyOnceWith({
      where: {
        tokenHash: digest('original'),
        revokedAt: null,
        user: { isActive: true },
        expiresAt: { lte: expiresAt },
      },
      select: { id: true },
    });
  });

  it('leaves the winner intact when a competing refresh loses the update', async () => {
    authSession.updateManyAndReturn
      .mockResolvedValueOnce([{ id, expiresAt, user }])
      .mockResolvedValueOnce([]);
    authSession.findUnique.mockResolvedValueOnce(null);

    const [winner, loser] = await Promise.all([
      service.rotate('original'),
      service.rotate('original'),
    ]);

    assert(typeof winner !== 'string');
    expect(loser).toBe('invalid');
    expect(authSession.updateManyAndReturn).toHaveBeenCalledTimes(2);
    expect(invalidate).not.toHaveBeenCalled();
    expect(authSession.create).not.toHaveBeenCalled();
  });

  it('revokes only the matching live digest and ignores repeated logout', async () => {
    authSession.updateManyAndReturn
      .mockResolvedValueOnce([{ id, userId: user.id }])
      .mockResolvedValueOnce([]);

    await expect(service.revoke('current')).resolves.toBeUndefined();
    await expect(service.revoke('current')).resolves.toBeUndefined();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({
      userId: user.id,
      sessionId: id,
    });
    expect(authSession.updateManyAndReturn).toHaveBeenCalledTimes(2);
    for (const call of [1, 2]) {
      expect(authSession.updateManyAndReturn).toHaveBeenNthCalledWith(call, {
        where: { tokenHash: digest('current'), revokedAt: null },
        data: { revokedAt: loginTime },
        select: { id: true, userId: true },
      });
    }
  });

  it('propagates database failures without attaching the input', async () => {
    const failure = new Error('database unavailable');
    authSession.create.mockRejectedValueOnce(failure);
    authSession.updateManyAndReturn.mockRejectedValueOnce(failure);
    authSession.updateManyAndReturn.mockRejectedValueOnce(failure);

    await expect(service.create(user.id)).rejects.toBe(failure);
    await expect(service.rotate('original')).rejects.toBe(failure);
    await expect(service.revoke('original')).rejects.toBe(failure);
    expect(invalidate).not.toHaveBeenCalled();
    expect(failure.message).toBe('database unavailable');
  });
});
