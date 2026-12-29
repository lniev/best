import { randomBytes } from 'node:crypto';
import type { PrismaService } from '../../../../database/prisma.service.js';
import type { CatalogOwner } from '../catalog/index.js';
import {
  digest,
  loginSchema,
  requireDevice,
  sameLogin,
  type Login,
} from './channel.js';
import type { DeviceTrust } from './directory.js';

// Internal login adapter. Only the login service holding the authenticated
// AuthSession row can issue a ticket. No lookup by bearer subject or window ID.
export class DeviceSessions implements DeviceTrust {
  private tickets = new Map<string, { login: Login; expires: number }>();
  constructor(
    private readonly db: Pick<
      PrismaService,
      'authSession' | 'mcpDevice' | 'mcpConnection'
    >,
  ) {}
  async issue(authenticated: Login, signal: AbortSignal) {
    const login = Object.freeze(loginSchema.parse(authenticated));
    requireDevice(await this.active(login, signal));
    const now = Date.now();
    for (const [key, value] of this.tickets)
      if (value.expires <= now) this.tickets.delete(key);
    requireDevice(this.tickets.size < 1024 && !signal.aborted);
    const ticket = randomBytes(32).toString('base64url');
    this.tickets.set(digest(ticket), { login, expires: now + 15_000 });
    return ticket;
  }
  discard(login: Login) {
    for (const [key, value] of this.tickets)
      if (sameLogin(value.login, login)) this.tickets.delete(key);
  }
  async authenticate(ticket: string, signal: AbortSignal) {
    const key = digest(ticket);
    const record = this.tickets.get(key);
    this.tickets.delete(key);
    if (
      !record ||
      Date.now() >= record.expires ||
      !(await this.active(record.login, signal))
    )
      return null;
    return Date.now() < record.expires ? record.login : null;
  }
  async active(login: Login, signal: AbortSignal) {
    const { userId, sessionId } = loginSchema.parse(login);
    signal.throwIfAborted();
    const session = await this.db.authSession.findFirst({
      where: {
        id: sessionId,
        userId,
        revokedAt: null,
        user: { isActive: true },
        expiresAt: { gt: new Date() },
      },
      select: { id: true, userId: true, expiresAt: true },
    });
    return (
      !signal.aborted &&
      session?.id === sessionId &&
      session.userId === userId &&
      session.expiresAt.getTime() > Date.now()
    );
  }
  async lookup(userId: number, deviceId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const row = await this.db.mcpDevice.findFirst({
      where: { id: deviceId, userId, revokedAt: null },
      select: { id: true, keyHash: true, generation: true },
    });
    signal.throwIfAborted();
    return row
      ? { deviceId: row.id, keyHash: row.keyHash, generation: row.generation }
      : null;
  }
  async profile(
    { userId, device }: CatalogOwner,
    profileHash: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    requireDevice(device);
    const rows = await this.db.mcpConnection.findMany({
      where: {
        userId,
        deviceId: device.deviceId,
        profileHash,
        deletedAt: null,
        device: {
          generation: device.generation,
          keyHash: device.keyHash,
          revokedAt: null,
        },
      },
      select: { id: true, revision: true, enabled: true },
      take: 2,
    });
    signal.throwIfAborted();
    if (!rows.length) return null;
    requireDevice(rows.length === 1 && rows[0].enabled);
    return { connectionId: rows[0].id, expectedRevision: rows[0].revision };
  }
}
