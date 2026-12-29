import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  ErrorCode,
  decidePluginAppReadSchema,
  describePluginAppReadSchema,
  mcpResultSchema,
  pluginAppApprovalSchema,
  pluginAppInputSchema,
  pluginAppInvocationSchema,
  pluginAppResultSchema,
  pluginReadAtSchema,
  preparePluginAppReadSchema,
  readPluginToolDeclaration,
  type DecidePluginAppRead,
  type DescribePluginAppRead,
  type McpResult,
  type PluginAppApproval,
  type PluginAppInput,
  type PluginAppInvocation,
  type PluginAppResult,
  type PreparePluginAppRead,
} from '@best/contracts';
import { BusinessException } from '../../../common/exceptions/business.exception.js';
import type { PrismaService } from '../../../database/prisma.service.js';
import type {
  AuthLogin,
  AuthSessionLifecycle,
} from '../../auth/auth-session-lifecycle.js';
import {
  allow,
  checked,
  McpCatalogError,
  type CatalogBinding,
} from '../mcp/catalog/catalog-policy.js';
import type { McpCatalogService } from '../mcp/catalog/index.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import { AppReadAttempt, type AppReadView } from './plugin-app-evidence.js';
import type { PluginSession } from './plugin-http.js';
import type {
  CurrentPluginTool,
  PluginReadAccess,
  PluginReadBindingService,
} from './plugin-read-binding.service.js';
import type { PluginReadRegistry } from './plugin-read-registry.js';
import { pluginReadRevision } from './plugin-read-revision.js';
import { pluginReadSource, type PinnedRead } from './plugin-read-source.js';
import { conflict } from './plugin-repository.js';
import type { PluginPackageStorage } from './storage/plugin-package.storage.js';

export type { AppReadView } from './plugin-app-evidence.js';
export type AppIntent =
  | { kind: 'input'; installationId: string; body: DescribePluginAppRead }
  | { kind: 'prepare'; installationId: string; body: PreparePluginAppRead }
  | { kind: 'decide'; installationId: string; body: DecidePluginAppRead };
export interface AppHostAuthority {
  // Only the trusted channel may issue a one-use proof. No HTTP body or
  // renderer-supplied identifier is sufficient to reconstruct this object.
  take(proof: object, login: AuthLogin, intent: AppIntent): AppReadView | null;
}
export type AppReadRequest = Readonly<{
  session: PluginSession;
  installationId: string;
  proof: object;
}>;
export type AppDispatch = Readonly<{
  login: AuthLogin;
  pin: PinnedRead;
  binding: CatalogBinding;
  invocation: PluginAppInvocation;
  signal: AbortSignal;
  check(signal: AbortSignal): Promise<void>;
  beforeCall(signal: AbortSignal): Promise<void>;
}>;
export interface AppReadTransport {
  dispatch(input: AppDispatch): Promise<McpResult>;
}
export type AppReadDependencies = {
  db: PrismaService;
  storage: PluginPackageStorage;
  bindings: PluginReadBindingService;
  registry: PluginReadRegistry;
  sessions: AuthSessionLifecycle;
  catalog: McpCatalogService;
  hosts: AppHostAuthority;
  transport: AppReadTransport;
};

type Point = 'select' | 'invoke' | 'dispatch' | 'receive' | 'display';

function exact<T>(value: T, original: unknown) {
  if (!isDeepStrictEqual(value, original)) throw new McpCatalogError('invalid');
  return value;
}

// Only used on validated, depth-limited JSON. A transport must not be able
// to change a nested argument after its final authorization check.
function freezePayload(value: unknown) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezePayload(child);
    Object.freeze(value);
  }
}

// Keep the remote approval path's reflection checks without retaining the
// credential in the form, decision record, transport input or result.
function protect(value: unknown, token?: string) {
  if (!token) return;
  const bytes = Buffer.from(token);
  try {
    const content = JSON.stringify(value);
    for (const form of [
      token,
      JSON.stringify(token).slice(1, -1),
      encodeURIComponent(token),
      bytes.toString('base64'),
      bytes.toString('base64url'),
      bytes.toString('hex'),
    ]) {
      if (content.includes(form)) throw new McpCatalogError('invalid');
    }
  } finally {
    bytes.fill(0);
  }
}

export class PluginAppReadService {
  private readonly active = new Map<AppReadView, AppReadAttempt>();
  private readonly instances = new WeakMap<AppReadView, string>();
  private readonly used = new WeakSet<object>();
  private closed = false;

  constructor(private readonly deps: AppReadDependencies) {}

  onModuleDestroy() {
    this.closed = true;
    for (const attempt of this.active.values()) attempt.close();
  }

  private host({ session, proof }: AppReadRequest, intent: AppIntent) {
    session.assertLive();
    session.signal.throwIfAborted();
    allow(
      !this.closed &&
        typeof this.deps.hosts?.take === 'function' &&
        typeof this.deps.transport?.dispatch === 'function' &&
        proof &&
        typeof proof === 'object' &&
        !this.used.has(proof),
    );
    this.used.add(proof);
    const login = Object.freeze({
      userId: session.userId,
      sessionId: session.sessionId,
    });
    const view = this.deps.hosts.take(proof, login, structuredClone(intent));
    if (view) this.active.get(view)?.live();
    allow(
      view &&
        !view.signal.aborted &&
        view.isCurrent() === true &&
        isDeepStrictEqual(login, view.login) &&
        view.at.installationId === intent.installationId,
    );
    return view;
  }

  private lookup(view: AppReadView, requestId: string) {
    const attempt = this.active.get(view);
    if (!attempt || attempt.requestId !== requestId)
      throw new BusinessException(ErrorCode.NOT_FOUND);
    return attempt;
  }

  // A host or registry abort can race the return of input or prepare.
  // Recheck immediately before the controller commits that original reply.
  assertPending(view: AppReadView, requestId: string) {
    const attempt = this.lookup(view, requestId);
    attempt.live();
    return attempt.pin;
  }

  private async run<T>(
    session: PluginSession,
    attempt: AppReadAttempt,
    work: (signal: AbortSignal, access: PluginReadAccess) => Promise<T>,
  ) {
    const signal = AbortSignal.any([session.signal, attempt.stop.signal]);
    try {
      return await waitForOperation(signal, async () => {
        attempt.live();
        const access = await this.deps.bindings.prepare(
          session,
          attempt.at,
          signal,
        );
        signal.throwIfAborted();
        attempt.live();
        allow(access.sidebarView === attempt.viewId);
        const result = await work(signal, access);
        signal.throwIfAborted();
        attempt.live();
        return result;
      });
    } catch (error) {
      attempt.close();
      session.signal.throwIfAborted();
      if (
        error instanceof BusinessException ||
        error instanceof McpCatalogError
      )
        throw error;
      throw new McpCatalogError('denied');
    }
  }

  private async check(
    session: PluginSession,
    attempt: AppReadAttempt,
    access: PluginReadAccess,
    point: Point,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    attempt.live();
    const revisions = pluginReadRevision(
      this.deps.db,
      this.deps.storage,
      session,
      readPluginToolDeclaration,
    );
    const source = pluginReadSource(session, {
      ...revisions,
      evidence: (tx) => attempt.evidence(tx, access),
    });
    const binding = await source.check(
      attempt.scope(attempt.pin),
      point,
      signal,
    );
    signal.throwIfAborted();
    attempt.live();
    return binding;
  }

  private async safePreview(
    tool: CurrentPluginTool,
    value: unknown,
    signal: AbortSignal,
  ) {
    const { pin, origin, hasCredential } = tool;
    const remote = await this.deps.catalog.remoteBinding(
      pin.at.userId,
      {
        connectionId: pin.connectionId,
        expectedRevision: pin.revision,
      },
      signal,
    );
    signal.throwIfAborted();
    allow(
      remote.ownerId === pin.at.userId &&
        remote.connectionId === pin.connectionId &&
        remote.revision === pin.revision &&
        remote.serviceId === pin.serviceId &&
        new URL(remote.endpoint).origin === origin &&
        (remote.credential !== undefined) === hasCredential,
    );
    protect(value, remote.credential);
  }

  async describePluginAppRead(
    req: AppReadRequest,
    input: DescribePluginAppRead,
  ): Promise<PluginAppInput> {
    const { installationId, session } = req;
    const body = checked(describePluginAppReadSchema, input);
    const view = this.host(req, { kind: 'input', installationId, body });
    const { link, viewId, ...target } = body;
    allow(
      view.viewId === viewId &&
        isDeepStrictEqual(
          view.at,
          checked(pluginReadAtSchema, { installationId, ...target }),
        ),
    );
    if (this.active.has(view)) conflict();
    const instanceId = this.instances.get(view) ?? randomUUID();
    this.instances.set(view, instanceId);
    const attempt = new AppReadAttempt(view, instanceId, link);
    this.active.set(view, attempt);
    attempt.stop.signal.addEventListener(
      'abort',
      () => {
        if (this.active.get(view) === attempt) this.active.delete(view);
      },
      { once: true },
    );
    return this.run(session, attempt, async (signal, access) => {
      const tool = await access.transaction((tx) =>
        attempt.current(tx, access),
      );
      signal.throwIfAborted();
      attempt.live();
      const watcher = this.deps.sessions.watch(
        attempt.login,
        AbortSignal.any([attempt.stop.signal, view.signal]),
      );
      attempt.register(
        this.deps.registry.register(attempt.login, tool.pin, watcher),
      );
      await this.check(session, attempt, access, 'select', signal);
      const inputSchema = tool.definition.declaration.inputSchema;
      await this.safePreview(tool, inputSchema, signal);
      await this.check(session, attempt, access, 'select', signal);
      return pluginAppInputSchema.parse({
        at: attempt.at,
        viewId,
        link,
        requestId: attempt.requestId,
        expiresAt: attempt.wait('editing'),
        inputSchema,
      });
    });
  }

  async preparePluginAppRead(
    req: AppReadRequest,
    input: PreparePluginAppRead,
  ): Promise<PluginAppApproval> {
    const { installationId, session } = req;
    const body = exact(checked(preparePluginAppReadSchema, input), input);
    const view = this.host(req, { kind: 'prepare', installationId, body });
    const attempt = this.lookup(view, body.requestId);
    attempt.resume('editing');
    return this.run(session, attempt, async (signal, access) => {
      await this.check(session, attempt, access, 'select', signal);
      const tool = await access.transaction((tx) =>
        attempt.current(tx, access),
      );
      const args = tool.definition.input.strict().safeParse(body.args);
      if (!args.success) throw new McpCatalogError('invalid');
      const { connectionId, serviceId, revision, toolId } = attempt.pin;
      const invocation = pluginAppInvocationSchema.parse({
        kind: 'app',
        callId: randomUUID(),
        connectionId,
        serviceId,
        revision,
        toolId,
        arguments: exact(args.data, body.args),
      });
      signal.throwIfAborted();
      attempt.live();
      const approvalId = attempt.preview(invocation);
      const { kind: _app, ...fields } = invocation;
      const details = {
        ...fields,
        approvalId,
        phase: 'invoke',
        viewId: attempt.viewId,
        requestId: attempt.requestId,
        service: tool.service,
        name: tool.binding.wireName,
        origin: tool.origin,
        hasCredential: tool.hasCredential,
        source: attempt.scope(attempt.pin).origin,
      };
      await this.safePreview(tool, details, signal);
      await this.check(session, attempt, access, 'invoke', signal);
      return pluginAppApprovalSchema.parse({
        ...details,
        expiresAt: attempt.wait('waiting'),
      });
    });
  }

  async decidePluginAppRead(
    req: AppReadRequest,
    input: DecidePluginAppRead,
    send: (data: PluginAppResult | null) => void,
  ): Promise<void> {
    const { installationId, session } = req;
    const body = checked(decidePluginAppReadSchema, input);
    const view = this.host(req, { kind: 'decide', installationId, body });
    const attempt = this.lookup(view, body.requestId);
    const invocation = attempt.claim(body);
    try {
      await this.run(session, attempt, async (signal, access) => {
        await this.check(session, attempt, access, 'invoke', signal);
        if (body.decision === 'deny') {
          attempt.live();
          signal.throwIfAborted();
          return send(null);
        }
        const tool = await access.transaction((tx) =>
          attempt.current(tx, access),
        );
        signal.throwIfAborted();
        attempt.approve(body);
        const result = await this.dispatch(
          session,
          attempt,
          access,
          signal,
          invocation,
        );
        await this.check(session, attempt, access, 'receive', signal);
        const parsed = tool.definition.output.strict().safeParse(result.output);
        if (!parsed.success) throw new McpCatalogError('invalid');
        exact(parsed.data, result.output);
        await this.safePreview(tool, result.output, signal);
        attempt.received(result);
        const data = pluginAppResultSchema.parse({
          ...result,
          requestId: attempt.requestId,
        });
        await this.check(session, attempt, access, 'display', signal);
        signal.throwIfAborted();
        attempt.live();
        send(data);
      });
    } finally {
      attempt.close();
    }
  }

  private async dispatch(
    session: PluginSession,
    attempt: AppReadAttempt,
    access: PluginReadAccess,
    signal: AbortSignal,
    invocation: PluginAppInvocation,
  ) {
    const binding = await this.check(
      session,
      attempt,
      access,
      'dispatch',
      signal,
    );
    const sent = structuredClone(invocation);
    freezePayload(sent);
    let claimed = false,
      started = false,
      closed = false;
    const check = async (parent: AbortSignal) => {
      allow(!closed && isDeepStrictEqual(sent, invocation));
      const scope = AbortSignal.any([signal, parent]);
      await this.check(session, attempt, access, 'dispatch', scope);
      scope.throwIfAborted();
      attempt.live();
      allow(!closed && isDeepStrictEqual(sent, invocation));
    };
    const beforeCall = async (parent: AbortSignal) => {
      allow(!claimed);
      claimed = true;
      await check(parent);
      parent.throwIfAborted();
      signal.throwIfAborted();
      attempt.live();
      allow(!closed && isDeepStrictEqual(sent, invocation));
      started = true;
    };
    try {
      signal.throwIfAborted();
      attempt.live();
      const answer = await this.deps.transport.dispatch({
        login: attempt.login,
        pin: attempt.pin,
        binding,
        invocation: sent,
        signal,
        check,
        beforeCall,
      });
      signal.throwIfAborted();
      attempt.live();
      allow(started && isDeepStrictEqual(sent, invocation));
      const result = exact(checked(mcpResultSchema, answer), answer);
      allow(result.callId === invocation.callId);
      return result;
    } finally {
      closed = true;
    }
  }
}
