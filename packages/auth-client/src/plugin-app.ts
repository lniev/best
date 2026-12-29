import {
  decidePluginAppReadSchema,
  describePluginAppReadSchema,
  pluginParamsSchema,
  pluginResourcesSchema,
  preparePluginAppReadSchema,
  readPluginResourcesSchema,
  type PluginResources,
} from '@best/contracts';
import { z } from 'zod';
import type { PluginSession } from './plugin-session.js';

const targetSchema = pluginResourcesSchema.omit({ files: true });
const id = pluginParamsSchema.shape.installationId;
const channel = readPluginResourcesSchema.extend(pluginParamsSchema.shape);
const close = z.strictObject({ kind: z.literal('close'), closeKey: id });
const activate = z.strictObject({
  kind: z.literal('activate'),
  challenge: id,
  target: targetSchema,
});
const action = z.strictObject({
  kind: z.literal('action'),
  challenge: id,
  request: id,
  intent: z.unknown(),
});
const base = '/api/auth/plugin-app/';
const stepHeader = 'X-Best-App-Step';
const requestHeader = 'X-Best-App-Request';
const json = { 'Content-Type': z.literal('application/json') };
const options = z.strictObject({
  method: z.literal('POST'),
  body: z.string().max(64 * 1024),
  headers: z.union([
    z.strictObject(json),
    z.strictObject({ ...json, [stepHeader]: id }),
    z.strictObject({ ...json, [stepHeader]: id, [requestHeader]: id }),
  ]),
  credentials: z.enum(['include', 'omit']),
  cache: z.literal('no-store'),
  redirect: z.literal('error'),
  referrerPolicy: z.literal('no-referrer'),
  keepalive: z.boolean(),
  signal: z.custom<AbortSignal>((value) => value instanceof AbortSignal),
});

type AppPost = Readonly<
  Omit<z.input<typeof options>, 'headers'> & {
    headers: Readonly<Record<string, string>>;
  }
>;
export type AppTarget = Readonly<Omit<PluginResources, 'files'>>;
type Phase = 'new' | 'resources' | 'activate' | 'input' | 'prepare' | 'decide' | 'busy' | 'closed';

function check(value: unknown): asserts value {
  if (!value) throw new DOMException('应用请求已失效', 'AbortError');
}

// Only the trusted host reads frames, verifies display and obtains user intent.
// This adapter pins its exact outgoing channel, view and one outstanding action.
export function createPluginAppAccess(session: PluginSession | null, original: AppTarget) {
  const target = targetSchema.safeParse(original).data;
  if (!session || !target || target.userId !== session.userId || !session.current()) return null;
  const { installationId, revisionId, viewId, version } = target;
  const identity = Object.freeze({
    userId: session.userId,
    sessionId: crypto.randomUUID(),
    expiresAt: session.expiresAt,
  });
  const origin = window.location.origin;
  const plugins = '/api/agent/plugins/';
  const app = plugins + 'v2/' + installationId + '/read/app/';
  const used = new Set<string>();
  let phase: Phase = 'new';
  let stream: AbortSignal | undefined;
  let pending:
    | { request: string; intent: string; confirmed: boolean; next: Phase; completed: number }
    | undefined;
  let failed = false;
  let prepared: string | undefined;

  function consume(value: string) {
    check(!used.has(value));
    used.add(value);
  }

  function admit(path: string, init: z.infer<typeof options>, body: unknown): Phase {
    const { headers, credentials, signal, keepalive } = init;
    const step = stepHeader in headers ? headers[stepHeader] : undefined;
    const request = requestHeader in headers ? headers[requestHeader] : undefined;
    const internal = path === base + 'channel' || path === base + 'control';
    check(internal ? credentials === 'include' && !step : credentials === 'omit' && step);
    check(phase !== 'closed');
    if (keepalive) {
      check(stream?.aborted && signal !== stream && path === base + 'control');
      consume(close.parse(body).closeKey);
      pending = undefined;
      used.clear();
      return 'closed';
    }
    check(!failed);
    if (path === base + 'channel') {
      const value = channel.parse(body);
      check(
        phase === 'new' &&
          value.installationId === installationId &&
          value.expectedVersion === version &&
          value.revisionId === revisionId &&
          value.viewId === viewId,
      );
      stream = signal;
      return 'resources';
    }
    check(stream === signal);
    if (path === plugins + installationId + '/resources') {
      const value = readPluginResourcesSchema.parse(body);
      check(
        phase === 'resources' &&
          step &&
          !request &&
          value.expectedVersion === version &&
          value.revisionId === revisionId &&
          value.viewId === viewId,
      );
      consume(step);
      return 'activate';
    }
    if (path === base + 'control') {
      if (phase === 'activate') {
        const value = activate.parse(body);
        check(JSON.stringify(value.target) === JSON.stringify(target));
        consume(value.challenge);
        return 'input';
      }
      const value = action.parse(body);
      check(
        phase === 'busy' &&
          pending &&
          !pending.confirmed &&
          value.request === pending.request &&
          JSON.stringify(value.intent) === pending.intent,
      );
      consume(value.challenge);
      pending.confirmed = true;
      return 'busy';
    }
    check(
      (phase === 'input' || phase === 'prepare' || phase === 'decide') &&
        path === app + phase &&
        step &&
        request,
    );
    if (phase === 'input') {
      const input = describePluginAppReadSchema.parse(body);
      check(
        input.expectedVersion === version &&
          input.expectedRevisionId === revisionId &&
          input.viewId === viewId,
      );
    } else if (phase === 'prepare') {
      prepared = preparePluginAppReadSchema.parse(body).requestId;
    } else {
      check(decidePluginAppReadSchema.parse(body).requestId === prepared);
      prepared = undefined;
    }
    consume(step);
    consume(request);
    pending = {
      request,
      intent: JSON.stringify({ kind: phase, installationId, body }),
      confirmed: false,
      next: phase === 'input' ? 'prepare' : phase === 'prepare' ? 'decide' : 'input',
      completed: 0,
    };
    return 'busy';
  }

  const post = async (path: string, input: AppPost) => {
    try {
      const init = options.parse(input);
      const body: unknown = JSON.parse(init.body);
      check(JSON.stringify(body) === init.body && session.current() && !init.signal.aborted);
      const next = admit(path, init, body);
      phase = next === 'closed' ? 'closed' : 'busy';
      const response = await session.send(new URL(path, origin), init);
      if (
        next !== 'closed' &&
        (failed || (next === 'busy' && response.ok && !pending?.confirmed))
      ) {
        void response.body?.cancel().catch(() => {});
        throw new DOMException('应用请求已失效', 'AbortError');
      }
      if (response.status !== 200) {
        failed = true;
        pending = undefined;
      } else if (next === 'busy') {
        // Action and control may finish in either order. Neither one alone
        // opens the next operation, and no request can replace a lost one.
        check(pending?.confirmed);
        if (++pending.completed === 2) {
          phase = pending.next;
          pending = undefined;
        }
      } else {
        phase = next;
      }
      return response;
    } catch {
      failed = true;
      pending = undefined;
      throw new DOMException('应用请求已失效', 'AbortError');
    }
  };
  return Object.freeze({
    login: () => (session.current() ? identity : null),
    signal: session.signal,
    post,
  });
}
