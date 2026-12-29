import { createHash, randomBytes } from 'node:crypto';
import type { LoginResponse } from '@best/contracts';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';
import { AuthSessionLifecycle } from './auth-session-lifecycle.js';

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SessionCredential = {
  id: string;
  refreshToken: string;
  expiresAt: Date;
};

type RotatedSession = SessionCredential & {
  user: LoginResponse['user'];
};

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class AuthSessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: AuthSessionLifecycle,
  ) {}

  async create(userId: number): Promise<SessionCredential> {
    const refreshToken = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    const { id } = await this.prisma.authSession.create({
      data: { userId, tokenHash: hashToken(refreshToken), expiresAt },
      select: { id: true },
    });
    return { id, refreshToken, expiresAt };
  }

  async rotate(
    refreshToken: string,
  ): Promise<RotatedSession | 'invalid' | 'expired'> {
    const nextToken = randomBytes(32).toString('base64url');
    const now = new Date();
    const eligible = {
      tokenHash: hashToken(refreshToken),
      revokedAt: null,
      user: { isActive: true },
    };

    // The unique digest is consumed by the update itself, even on concurrent requests.
    const [session] = await this.prisma.authSession.updateManyAndReturn({
      where: { ...eligible, expiresAt: { gt: now } },
      data: { tokenHash: hashToken(nextToken) },
      select: {
        id: true,
        expiresAt: true,
        user: { select: { id: true, username: true } },
      },
    });
    if (session) {
      return { refreshToken: nextToken, ...session };
    }

    const expired = await this.prisma.authSession.findUnique({
      where: { ...eligible, expiresAt: { lte: now } },
      select: { id: true },
    });
    return expired ? 'expired' : 'invalid';
  }

  async revoke(refreshToken: string): Promise<void> {
    const [row] = await this.prisma.authSession.updateManyAndReturn({
      where: { tokenHash: hashToken(refreshToken), revokedAt: null },
      data: { revokedAt: new Date() },
      select: { id: true, userId: true },
    });
    if (row)
      await this.lifecycle.invalidate({
        userId: row.userId,
        sessionId: row.id,
      });
  }
}
