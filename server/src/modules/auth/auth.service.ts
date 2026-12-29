import { randomBytes } from 'node:crypto';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  ErrorCode,
  type LoginDto,
  type LoginResponse,
} from '@best/contracts';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { BusinessException } from '../../common/exceptions/business.exception.js';
import { PrismaService } from '../../database/prisma.service.js';
import {
  AuthSessionService,
  type SessionCredential,
} from './auth-session.service.js';
import { PasswordService } from './password.service.js';

@Injectable()
export class AuthService implements OnModuleInit {
  private dummyHash: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly jwt: JwtService,
    private readonly sessions: AuthSessionService,
  ) {}

  async onModuleInit() {
    // Pay the same verification cost on misses without hashing twice per request.
    this.dummyHash = await this.passwords.hash(randomBytes(32).toString('hex'));
  }

  async login({ username, password }: LoginDto, previousToken?: string) {
    const user = await this.prisma.user.findUnique({
      where: { username },
      select: { id: true, passwordHash: true, isActive: true },
    });
    const matches = await this.passwords.verify(
      user?.passwordHash ?? this.dummyHash,
      password,
    );
    if (!user?.isActive || !matches) {
      throw new BusinessException(ErrorCode.INVALID_CREDENTIALS);
    }

    const session = await this.sessions.create(user.id);
    return this.issueSession({ id: user.id, username }, session, previousToken);
  }

  async refresh(refreshToken: string | undefined) {
    if (!refreshToken) {
      throw new BusinessException(ErrorCode.UNAUTHORIZED);
    }
    const session = await this.sessions.rotate(refreshToken);
    if (session === 'invalid') {
      throw new BusinessException(ErrorCode.TOKEN_INVALID);
    }
    if (session === 'expired') {
      throw new BusinessException(ErrorCode.TOKEN_EXPIRED);
    }
    return this.issueSession(session.user, session);
  }

  async logout(refreshToken: string | undefined) {
    if (refreshToken) await this.sessions.revoke(refreshToken);
  }

  private async issueSession(
    user: LoginResponse['user'],
    { id, refreshToken, expiresAt }: SessionCredential,
    previousToken?: string,
  ) {
    try {
      const data: LoginResponse = {
        accessToken: await this.jwt.signAsync({
          sub: String(user.id),
          sid: id,
        }),
        tokenType: 'Bearer',
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        user,
      };
      // A successful replacement invalidates only the browser's prior cookie.
      if (previousToken) await this.sessions.revoke(previousToken);
      return { data, refreshToken, expiresAt };
    } catch (error) {
      // No usable cookie can be delivered for this new or rotated credential.
      await this.sessions.revoke(refreshToken);
      throw error;
    }
  }
}
