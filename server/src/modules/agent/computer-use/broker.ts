import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import {
  ErrorCode,
  cloudComputerActionSchema,
  cloudProjectDeviceSchema,
  cloudProjectFileActionSchema,
  remoteBrowserActionSchema,
  ISOLATED_BROWSER_ID,
  cloudComputerDeviceListSchema,
  cloudComputerDeviceSchema,
  cloudComputerJobSchema,
  cloudComputerReplySchema,
  type CloudDeviceAction,
  type CloudComputerDevice,
  type CloudProjectDevice,
  type CloudComputerDeviceList,
  type CloudComputerJob,
  type CloudComputerPoll,
  type CloudComputerReply,
  type CloudComputerResult,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { AuthLogin } from '../../auth/auth-session-lifecycle.js';

export const computerStopped = Symbol('computer stopped');

export type CloudComputerLogin = AuthLogin;

export type CloudComputerTurn = {
  browser?: boolean;
  project?: boolean;
  invoke(
    action: CloudDeviceAction,
    signal: AbortSignal,
  ): Promise<CloudComputerResult>;
  signal: AbortSignal;
  close(): void;
};

export type ProjectClaim = {
  open(
    conversationId: string,
    assistantId: string,
    signal: AbortSignal,
  ): CloudComputerTurn;
  close(): void;
};

const MAX_DEVICES = 12;
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const POLL_LONG_MS = 7_000;
const POLL_ACTIVE_MS = 1_000;
const DEVICE_TTL_MS = 18_000;
const ACTION_TIMEOUT_MS = 125_000;

const conversationSchema = cloudComputerJobSchema.shape.conversationId;
const assistantSchema = cloudComputerJobSchema.shape.assistantId;

type Timer = ReturnType<typeof setTimeout>;

type PendingJob = {
  payload: CloudComputerJob;
  delivered: boolean;
  finish: (result?: CloudComputerResult) => void;
};

type Round = {
  readonly assistantId: string;
  readonly conversationId: string;
  readonly end: (abort: boolean, reason?: unknown) => void;
  job?: PendingJob;
};

type Waiter = {
  readonly finish: (poll: CloudComputerPoll) => void;
};

type Device = {
  readonly login: CloudComputerLogin;
  readonly key: Buffer;
  readonly device: CloudComputerDevice | CloudProjectDevice;
  claimed?: boolean;
  readonly onDisconnect: () => void;
  ttl?: Timer;
  round?: Round;
  waiter?: Waiter;
};

const idlePoll = (): CloudComputerPoll => ({
  job: null,
  activeAssistantId: null,
});

const failure = () => new BusinessException(ErrorCode.CONFLICT);
const invalid = () => new BusinessException(ErrorCode.INVALID_PARAMS);
const unauthorized = () => new BusinessException(ErrorCode.UNAUTHORIZED);
const forbidden = () => new BusinessException(ErrorCode.FORBIDDEN);

const arm = (timer: Timer): Timer => {
  timer.unref();
  return timer;
};

const roundKey = (
  userId: number,
  conversationId: string,
  assistantId: string,
) => `${userId}\u0000${conversationId}\u0000${assistantId}`;

const isUserId = (userId: unknown): userId is number =>
  typeof userId === 'number' && Number.isSafeInteger(userId) && userId > 0;

const isValidLogin = (login: unknown): login is CloudComputerLogin => {
  if (!login || typeof login !== 'object') return false;
  const value = login as Record<string, unknown>;
  return (
    isUserId(value.userId) &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0
  );
};

const isInputSignal = (signal: unknown): signal is AbortSignal =>
  signal instanceof AbortSignal;

// Returns the canonical 32-byte key, or undefined when the input is not the
// unpadded base64url encoding of exactly 32 bytes.
const decodeKey = (key: unknown): Buffer | undefined => {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) return undefined;
  const bytes = Buffer.from(key, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== key)
    return undefined;
  return bytes;
};

const deviceSchema = cloudComputerDeviceSchema.or(cloudProjectDeviceSchema);
const parseDevice = (raw: unknown): Device['device'] => {
  const parsed = deviceSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  return parsed.data;
};

const parseReply = (raw: unknown): CloudComputerReply => {
  const parsed = cloudComputerReplySchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  return parsed.data;
};

const safeCall = (callback: () => void): void => {
  try {
    callback();
  } catch {
    // Disconnect callbacks must not interrupt cleanup.
  }
};

@Injectable()
export class CloudComputerBroker implements OnModuleDestroy {
  private readonly devices = new Map<string, Device>();
  private readonly byUser = new Map<number, Set<string>>();
  private readonly rounds = new Set<string>();
  private closing = false;

  list(userId: number): CloudComputerDeviceList {
    if (!isUserId(userId)) return { list: [] };
    const list: CloudComputerDeviceList['list'] = [];
    for (const id of this.byUser.get(userId) ?? []) {
      const device = this.devices.get(id);
      if (device && device.device.kind !== 'project')
        list.push({ ...device.device });
    }
    return cloudComputerDeviceListSchema.parse({ list });
  }

  register(
    login: CloudComputerLogin,
    device: Device['device'],
    key: string,
    onDisconnect: () => void,
  ): void {
    if (this.closing) throw failure();
    if (!isValidLogin(login) || typeof onDisconnect !== 'function')
      throw invalid();
    const parsed = parseDevice(device);
    if (parsed.id === ISOLATED_BROWSER_ID || parsed.kind === 'isolated')
      throw invalid();
    const decoded = decodeKey(key);
    if (!decoded) throw invalid();
    const existing = this.devices.get(parsed.id);
    if (existing) {
      // Only the same account and session may refresh the same device, and
      // only with the same key. The old connection and its listeners stay.
      if (
        !timingSafeEqual(existing.key, decoded) ||
        existing.device.kind !== parsed.kind ||
        (existing.device.kind === 'project' &&
          parsed.kind === 'project' &&
          existing.device.conversationId !== parsed.conversationId) ||
        existing.login.userId !== login.userId ||
        existing.login.sessionId !== login.sessionId
      )
        throw forbidden();
      // Each connect creates a fresh watcher; release the new one, keep the old.
      this.resetTtl(existing);
      if (existing.onDisconnect !== onDisconnect) safeCall(onDisconnect);
      return;
    }
    const ids = this.byUser.get(login.userId);
    if ((ids?.size ?? 0) >= MAX_DEVICES) throw failure();
    const created: Device = {
      login: { userId: login.userId, sessionId: login.sessionId },
      key: decoded,
      device: parsed,
      onDisconnect,
    };
    this.devices.set(parsed.id, created);
    let set = ids;
    if (!set) {
      set = new Set();
      this.byUser.set(login.userId, set);
    }
    set.add(parsed.id);
    this.resetTtl(created);
  }

  // Reserve before async admission. A duplicate send or a reconnect with
  // the same id must never inherit a previous request's file access.
  claimProject(
    login: CloudComputerLogin,
    id: string,
    conversationId: string,
  ): ProjectClaim | undefined {
    const device = this.devices.get(id);
    if (
      this.closing ||
      !isValidLogin(login) ||
      device?.device.kind !== 'project' ||
      device.claimed ||
      device.login.userId !== login.userId ||
      device.login.sessionId !== login.sessionId ||
      device.device.conversationId !== conversationId
    )
      return;
    device.claimed = true;
    return {
      open: (current, assistantId, signal) => {
        if (this.devices.get(id) !== device || current !== conversationId)
          throw forbidden();
        return this.bind(device, current, assistantId, signal);
      },
      close: () => this.expire(device),
    };
  }

  disconnect(login: CloudComputerLogin, id: string, key: string): void {
    this.expire(this.verify(login, id, key));
  }

  cancel(
    login: CloudComputerLogin,
    id: string,
    key: string,
    assistantId: string,
  ): void {
    const device = this.verify(login, id, key);
    const parsed = assistantSchema.safeParse(assistantId);
    if (!parsed.success) throw invalid();
    const round = device.round;
    if (!round) return;
    if (round.assistantId !== parsed.data) throw forbidden();
    round.end(true, computerStopped);
  }

  reply(
    login: CloudComputerLogin,
    id: string,
    key: string,
    reply: CloudComputerReply,
  ): void {
    const device = this.verify(login, id, key);
    const parsed = parseReply(reply);
    if (device.device.kind === 'project' && parsed.result.image !== undefined)
      throw invalid();
    const round = device.round;
    const job = round?.job;
    if (
      !round ||
      !job ||
      !job.delivered ||
      job.payload.id !== parsed.id ||
      job.payload.assistantId !== parsed.assistantId
    )
      throw failure();
    // Settles the job before resolving so a repeated reply is rejected.
    job.finish(parsed.result);
  }

  poll(
    login: CloudComputerLogin,
    id: string,
    key: string,
    signal: AbortSignal,
  ): Promise<CloudComputerPoll> {
    const device = this.verify(login, id, key);
    if (!isInputSignal(signal)) return Promise.reject(invalid());
    if (device.waiter) return Promise.reject(failure());
    return new Promise<CloudComputerPoll>((resolve) => {
      const abort = () => this.expire(device);
      const timer = arm(
        setTimeout(
          () => {
            waiter.finish({
              job: null,
              activeAssistantId: device.round?.assistantId ?? null,
            });
          },
          device.round ? POLL_ACTIVE_MS : POLL_LONG_MS,
        ),
      );
      const waiter: Waiter = {
        finish: (value) => {
          if (device.waiter !== waiter) return;
          device.waiter = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', abort);
          resolve(value);
        },
      };
      device.waiter = waiter;
      this.resetTtl(device);
      if (signal.aborted) {
        this.expire(device);
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
      this.deliver(device);
    });
  }

  open(
    userId: number,
    deviceId: string,
    conversationId: string,
    assistantId: string,
    signal: AbortSignal,
  ): CloudComputerTurn {
    if (this.closing) throw failure();
    if (!isUserId(userId) || typeof deviceId !== 'string') throw invalid();
    const device = this.devices.get(deviceId);
    if (
      !device ||
      device.login.userId !== userId ||
      device.device.kind === 'project'
    )
      throw forbidden();
    return this.bind(device, conversationId, assistantId, signal);
  }

  private bind(
    device: Device,
    conversationId: string,
    assistantId: string,
    signal: AbortSignal,
  ): CloudComputerTurn {
    const conversation = conversationSchema.safeParse(conversationId);
    const assistant = assistantSchema.safeParse(assistantId);
    if (!conversation.success || !assistant.success || !isInputSignal(signal))
      throw invalid();
    if (signal.aborted) throw failure();
    const key = roundKey(
      device.login.userId,
      conversation.data,
      assistant.data,
    );
    if (this.rounds.has(key) || device.round) throw failure();

    const turnLifetime = new AbortController();
    const onAbort = () => round.end(true);
    const round: Round = {
      assistantId: assistant.data,
      conversationId: conversation.data,
      end: (abort, reason) => {
        if (device.round !== round) return;
        device.round = undefined;
        this.rounds.delete(key);
        signal.removeEventListener('abort', onAbort);
        round.job?.finish();
        device.waiter?.finish(idlePoll());
        if (device.device.kind === 'project') this.expire(device);
        if (abort) turnLifetime.abort(reason);
      },
    };
    // Bound synchronously to the device, even if invoke is never called.
    device.round = round;
    this.rounds.add(key);
    signal.addEventListener('abort', onAbort, { once: true });

    return {
      browser: device.device.kind === 'browser',
      project: device.device.kind === 'project',
      signal: turnLifetime.signal,
      close: () => round.end(Boolean(round.job)),
      invoke: (action, runSignal) => {
        if (device.round !== round || round.job)
          return Promise.reject(failure());
        if (!isInputSignal(runSignal)) return Promise.reject(invalid());
        if (runSignal.aborted) {
          round.end(true);
          return Promise.reject(failure());
        }
        const parsed = (
          device.device.kind === 'project'
            ? cloudProjectFileActionSchema
            : device.device.kind === 'browser'
              ? remoteBrowserActionSchema
              : cloudComputerActionSchema
        ).safeParse(action);
        if (!parsed.success) return Promise.reject(invalid());
        return new Promise<CloudComputerResult>((resolve, reject) => {
          const abort = () => round.end(true);
          const timer = arm(setTimeout(abort, ACTION_TIMEOUT_MS));
          const job: PendingJob = {
            payload: {
              id: randomUUID(),
              conversationId: round.conversationId,
              assistantId: round.assistantId,
              action: parsed.data,
            },
            delivered: false,
            finish: (result) => {
              if (round.job !== job) return;
              round.job = undefined;
              clearTimeout(timer);
              runSignal.removeEventListener('abort', abort);
              if (result) resolve(result);
              else reject(failure());
            },
          };
          round.job = job;
          runSignal.addEventListener('abort', abort, { once: true });
          this.deliver(device);
        });
      },
    };
  }

  onModuleDestroy(): void {
    this.closing = true;
    for (const device of this.devices.values()) this.expire(device);
  }

  private expire(device: Device): void {
    if (this.devices.get(device.device.id) !== device) return;
    // Remove the device from every index first so re-entrant calls fail.
    this.devices.delete(device.device.id);
    const ids = this.byUser.get(device.login.userId);
    if (ids) {
      ids.delete(device.device.id);
      if (ids.size === 0) this.byUser.delete(device.login.userId);
    }
    if (device.ttl !== undefined) {
      clearTimeout(device.ttl);
      device.ttl = undefined;
    }
    device.round?.end(true);
    device.waiter?.finish(idlePoll());
    safeCall(device.onDisconnect);
  }

  private verify(login: CloudComputerLogin, id: string, key: string): Device {
    if (!isValidLogin(login) || typeof id !== 'string') throw unauthorized();
    const given = decodeKey(key);
    if (!given) throw unauthorized();
    const device = this.devices.get(id);
    if (!device) throw unauthorized();
    if (
      !timingSafeEqual(given, device.key) ||
      device.login.userId !== login.userId ||
      device.login.sessionId !== login.sessionId
    )
      throw unauthorized();
    return device;
  }

  private deliver(device: Device): void {
    const waiter = device.waiter;
    const round = device.round;
    const job = round?.job;
    if (!waiter || !round || !job || job.delivered) return;
    job.delivered = true;
    waiter.finish({
      job: structuredClone(job.payload),
      activeAssistantId: round.assistantId,
    });
  }

  private resetTtl(device: Device): void {
    if (device.ttl !== undefined) clearTimeout(device.ttl);
    device.ttl = arm(
      setTimeout(() => {
        device.ttl = undefined;
        if (this.devices.get(device.device.id) === device) this.expire(device);
      }, DEVICE_TTL_MS),
    );
  }
}
