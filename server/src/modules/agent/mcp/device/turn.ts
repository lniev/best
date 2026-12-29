import { ApprovalCall, type DeviceApprovalHooks } from './approval.js';
import { randomBytes } from 'node:crypto';
import {
  CLOUD_TOOL_LIMITS,
  mcpInvocationSchema,
  mcpSelectionSchema,
  type McpDiscovery,
  type McpFailure,
  type McpInvocation,
  type McpResult,
} from '@best/contracts';
import { z } from 'zod';
import type { CatalogBinding, CatalogOwner } from '../catalog/index.js';
import {
  digest,
  hash,
  id,
  requireDevice,
  sameLogin,
  type DeviceMessage,
  type Login,
} from './channel.js';
import type { Directory } from './directory.js';

type Outcome = McpResult | McpFailure;
type Authorize = (
  binding: CatalogBinding,
  signal: AbortSignal,
) => Promise<boolean>;
export type DeviceTurn = {
  readonly owner: CatalogOwner;
  readonly directory: McpDiscovery;
  readonly signal: AbortSignal;
  resolve(toolId: string, signal: AbortSignal): Promise<CatalogBinding | null>;
  invokeWithApproval(
    request: McpInvocation,
    signal: AbortSignal,
    authorize: Authorize,
    hooks: DeviceApprovalHooks,
  ): Promise<Outcome>;
  invoke(
    request: McpInvocation,
    signal: AbortSignal,
    authorize: Authorize,
  ): Promise<Outcome>;
  close(): void;
};
const preflight = z.tuple([
  z.uuid(),
  z.uuid(),
  hash,
  z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\p{C}]+$/u),
  mcpSelectionSchema,
]);
type Preflight = z.infer<typeof preflight>;

// A hung policy/storage adapter cannot keep an expired turn alive.
async function bounded<T>(signal: AbortSignal, work: () => Promise<T>) {
  signal.throwIfAborted();
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error('cancelled'));
  });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([work(), stopped]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export class Reservation {
  readonly proof = randomBytes(32).toString('base64url');
  private readonly expires = Date.now() + 15_000;
  private readonly timer: NodeJS.Timeout;
  private readonly lifetime = new AbortController();
  private readonly data: Preflight;
  private claimed = false;
  private assistant?: string;
  private pending?: ApprovalCall;
  private busy = false;
  private used = new Set<string>();
  private bytes = 0;
  private parent?: AbortSignal;
  constructor(
    raw: unknown,
    private readonly login: Login,
    private readonly local: Directory,
    private readonly check: () => Promise<void>,
    private readonly write: (...packet: unknown[]) => void,
    private readonly release: () => void,
  ) {
    this.data = preflight.parse(raw);
    requireDevice(
      this.data[4].toolIds.every((key) =>
        local.directory.tools.list.some((t) => t.id === key),
      ),
    );
    // A rejected preflight never registers a reservation or a release callback.
    this.timer = setTimeout(() => this.close(), 15_000);
  }
  close = () => {
    if (this.lifetime.signal.aborted) return;
    clearTimeout(this.timer);
    this.parent?.removeEventListener('abort', this.close);
    this.lifetime.abort();
    this.release();
  };
  async claim(
    login: Login,
    message: DeviceMessage,
    assistantId: string,
    parent: AbortSignal,
  ): Promise<DeviceTurn> {
    requireDevice(!this.claimed);
    this.claimed = true;
    const { signal } = this.lifetime;
    const [conversation, client, body, destination] = this.data;
    try {
      requireDevice(
        !signal.aborted &&
          !parent.aborted &&
          Date.now() < this.expires &&
          sameLogin(this.login, login) &&
          conversation === message.conversationId &&
          client === message.clientMessageId &&
          destination === message.destination &&
          message.body.length > 0 &&
          message.body.length <= 128 * 1024 &&
          body === digest(message.body),
      );
      this.assistant = id.parse(assistantId);
      this.parent = parent;
      parent.addEventListener('abort', this.close, { once: true });
      await bounded(signal, this.check);
      requireDevice(!signal.aborted && Date.now() < this.expires);
      clearTimeout(this.timer);
      this.write('bind', this.proof, this.assistant);
      requireDevice(!signal.aborted);
      const directory = structuredClone(this.local.directory);
      directory.tools.list = directory.tools.list.filter((t) =>
        this.data[4].toolIds.includes(t.id),
      );
      return Object.freeze({
        owner: this.local.owner,
        directory,
        signal,
        resolve: this.resolve,
        invoke: async (request: McpInvocation): Promise<McpFailure> => ({
          callId: id.parse(request.callId),
          reason: 'unavailable',
        }),
        invokeWithApproval: this.invokeWithApproval,
        close: this.close,
      });
    } catch {
      this.close();
      throw new Error('unavailable');
    }
  }
  accept(kind: 'stage' | 'reply', raw: unknown) {
    const inbound = Array.isArray(raw)
      ? kind === 'stage'
        ? raw[0]
        : raw[1]?.callId
      : undefined;
    if (inbound !== this.pending?.callId && this.used.has(inbound)) return;
    this.pending?.accept(kind, raw);
  }
  private resolve = async (toolId: string, parent: AbortSignal) => {
    const signal = AbortSignal.any([this.lifetime.signal, parent]);
    if (signal.aborted || !this.data[4].toolIds.includes(toolId)) return null;
    try {
      return await bounded(signal, () => this.local.resolve(toolId, signal));
    } catch {
      return null;
    }
  };
  private invokeWithApproval = async (
    raw: McpInvocation,
    parent: AbortSignal,
    authorize: Authorize,
    hooks: DeviceApprovalHooks,
  ): Promise<Outcome> => {
    const parsed = mcpInvocationSchema.safeParse(raw);
    if (!parsed.success) throw new Error('invalid');
    const request = parsed.data;
    const { callId, toolId } = request;
    const failure = (reason: McpFailure['reason']): McpFailure => ({
      callId,
      reason,
    });
    if (
      typeof hooks?.waiting !== 'function' ||
      typeof hooks.running !== 'function'
    )
      return failure('unavailable');
    if (
      this.busy ||
      request.assistantId !== this.assistant ||
      request.conversationId !== this.data[0] ||
      this.used.has(callId) ||
      this.used.size >= CLOUD_TOOL_LIMITS.calls ||
      this.bytes >= CLOUD_TOOL_LIMITS.bytes
    )
      return failure('denied');
    this.used.add(callId);
    this.busy = true;
    const allowed = async (signal: AbortSignal) => {
      const binding = await this.resolve(toolId, signal);
      if (
        !binding ||
        binding.tool.connectionId !== request.connectionId ||
        binding.tool.serviceId !== request.serviceId ||
        binding.tool.revision !== request.revision ||
        (await bounded(signal, () => authorize(binding, signal))) !== true
      )
        return false;
      // Policy evaluation can itself block while a logout or revocation occurs.
      return !signal.aborted && !!(await this.resolve(toolId, signal));
    };

    try {
      const call = new ApprovalCall(
        callId,
        AbortSignal.any([this.lifetime.signal, parent]),
        hooks,
        allowed,
        (kind, ...args) => this.write(kind, this.proof, ...args),
      );
      this.pending = call;
      const result = await call.run(request);
      if ('output' in result) {
        this.bytes += Buffer.byteLength(JSON.stringify(result.output));
        if (this.bytes > CLOUD_TOOL_LIMITS.bytes) return failure('denied');
      }
      return result;
    } catch {
      return failure('unavailable');
    } finally {
      this.pending = undefined;
      this.busy = false;
    }
  };
}
