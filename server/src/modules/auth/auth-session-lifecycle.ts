import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request } from 'express';
import { z } from 'zod';
import { PrismaService } from '../../database/prisma.service.js';

export type AuthLogin = Readonly<{ userId: number; sessionId: string }>;
type Listener = (login: AuthLogin) => void | Promise<void>;

const sessionId = z.uuidv4().refine((value) => value === value.toLowerCase());
const claims = z.object({
  sub: z.string().regex(/^[1-9]\d{0,9}$/),
  exp: z.int(),
  sid: sessionId,
});
const loginSchema = z.strictObject({
  userId: z.int().positive().max(2147483647),
  sessionId,
});
const RECHECK_MS = 2_000;

function sameLogin(a: AuthLogin, b: AuthLogin) {
  return a.userId === b.userId && a.sessionId === b.sessionId;
}

@Injectable()
export class AuthSessionLifecycle implements OnModuleDestroy {
  private readonly listeners = new Set<Listener>();
  private readonly shutdown = new AbortController();
  private readonly logger = new Logger(AuthSessionLifecycle.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  // The ordinary guard intentionally projects only sub, including for legacy JWTs.
  async current(request: Request): Promise<AuthLogin | null> {
    const token = /^Bearer (\S+)$/i.exec(
      request.headers.authorization ?? '',
    )?.[1];
    if (!token) return null;
    const subject = (request as Request & { user?: { sub: string } }).user?.sub;
    let login: AuthLogin;
    try {
      const { sub, sid } = claims.parse(await this.jwt.verifyAsync(token));
      if (sub !== subject) return null;
      login = Object.freeze({ userId: Number(sub), sessionId: sid });
    } catch {
      return null;
    }
    return (await this.active(login)) ? login : null;
  }

  async active(login: AuthLogin, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted || this.shutdown.signal.aborted) return false;
    const parsed = loginSchema.safeParse(login);
    if (!parsed.success) return false;
    const bound = parsed.data;
    let revoked = false;
    const detach = this.onInvalidated((other) => {
      if (sameLogin(bound, other)) revoked = true;
    });
    try {
      const expiry = await this.expiry(bound);
      if (revoked || signal?.aborted || this.shutdown.signal.aborted)
        return false;
      if (expiry > Date.now()) return true;
      await this.invalidate(bound);
      return false;
    } finally {
      detach();
    }
  }

  private async expiry({ userId, sessionId }: AuthLogin): Promise<number> {
    const row = await this.prisma.authSession.findFirst({
      where: {
        id: sessionId,
        userId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
        user: { isActive: true },
      },
      select: { expiresAt: true },
    });
    return row?.expiresAt.getTime() ?? 0;
  }

  onInvalidated(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async invalidate(login: AuthLogin): Promise<void> {
    const snapshot = Object.freeze({
      userId: login.userId,
      sessionId: login.sessionId,
    });
    // A failing consumer must not prevent other consumers or cookie cleanup.
    await Promise.all(
      [...this.listeners].map(async (listener) => {
        try {
          await listener(snapshot);
        } catch {
          this.logger.error('Session invalidation listener failed');
        }
      }),
    );
  }

  // Watch only while a bound operation exists. Register before the first read
  // so a committed logout can also cancel a check already in flight.
  watch(login: AuthLogin, lifetime: AbortSignal): AbortSignal {
    const bound = Object.freeze(loginSchema.parse(login));
    const controller = new AbortController();
    const signal = AbortSignal.any([
      lifetime,
      this.shutdown.signal,
      controller.signal,
    ]);
    if (signal.aborted) return signal;
    const detach = this.onInvalidated((other) => {
      if (sameLogin(bound, other)) controller.abort();
    });
    let next: NodeJS.Timeout;
    let deadline: NodeJS.Timeout;
    let expiryTimer: NodeJS.Timeout;
    const stop = () => {
      if (!signal.aborted) void this.invalidate(bound);
    };
    const check = async () => {
      deadline = setTimeout(stop, RECHECK_MS);
      try {
        const expiry = await this.expiry(bound);
        if (signal.aborted) return;
        clearTimeout(deadline);
        const remaining = expiry - Date.now();
        if (remaining <= 0) return stop();
        clearTimeout(expiryTimer);
        expiryTimer = setTimeout(stop, remaining);
        if (remaining > RECHECK_MS)
          next = setTimeout(() => void check(), RECHECK_MS);
      } catch {
        stop();
      }
    };
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(next);
        clearTimeout(expiryTimer);
        clearTimeout(deadline);
        detach();
      },
      { once: true },
    );
    void check();
    return signal;
  }

  get closing(): boolean {
    return this.shutdown.signal.aborted;
  }

  onModuleDestroy() {
    this.shutdown.abort();
    this.listeners.clear();
  }
}
