import { isDeepStrictEqual } from 'node:util';
import {
  type SkillTool,
  type SkillToolList,
  type SkillDependencies,
  skillToolSchema,
  chatActivitySchema,
  mcpToolIdSchema,
  skillToolListSchema,
} from '@best/contracts';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import type { ModelReference } from '../model/model.service.js';
import type {
  AgentHistory,
  RecordedCall,
} from '../runtime/conversation-state.js';
import type { AgentSkills, SkillReference } from '../runtime/skill-session.js';
import {
  type AgentIdentity,
  type AgentTool,
  ToolError,
} from '../runtime/tool-policy.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import { SKILL_ACTIVITY, RESOURCE_ACTIVITY } from '../runtime/tool-activity.js';

// The reserved namespace distinguishes persisted read pairs from ordinary
// static tools even when a provider has since been removed.
export function isReadAlias(name: unknown): name is string {
  return (
    typeof name === 'string' && /^skill_tool_[a-zA-Z0-9_-]{1,53}$/.test(name)
  );
}
export const READ_PROVIDERS = Symbol('READ_PROVIDERS');
const ACCESS_MS = 2_000;
const QUERY_MS = 5_000;
type Failure = 'denied' | 'unavailable';
type Access =
  | { ok: true; bindingKey: string; grant: unknown }
  | { ok: false; reason: Failure };
type Scope = Readonly<{
  identity: Readonly<AgentIdentity>;
  skill: Readonly<SkillReference>;
  id: string;
  reference: Readonly<ModelReference>;
}>;

// Server-only adapter. A reviewed definition owns the business schemas and
// scope checks. Templates and request DTOs cannot register or replace it.
export type ReadProvider = Pick<
  SkillTool,
  'id' | 'name' | 'description' | 'effect'
> & {
  alias: string;
  input: z.ZodObject;
  output: z.ZodObject;
  inspect(
    userId: number,
    signal: AbortSignal,
  ): Promise<SkillTool['status'] | 'hidden'>;
  check(scope: Scope, signal: AbortSignal): Promise<Access>;
  query(
    grant: unknown,
    input: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<
    { ok: true; data: unknown } | { ok: false; reason: Failure | 'invalid' }
  >;
};

async function bounded<T>(
  parent: AbortSignal,
  ms: number,
  run: (signal: AbortSignal) => Promise<T>,
) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([parent, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), ms);
  try {
    return await waitForOperation(signal, () => run(signal));
  } catch {
    parent.throwIfAborted();
    throw new ToolError(
      deadline.signal.aborted ? 'tool-timeout' : 'tool-failed',
    );
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class ReadToolRegistry {
  private readonly providers = new Map<string, ReadProvider>();

  constructor(
    @Optional()
    @Inject(READ_PROVIDERS)
    definitions: readonly ReadProvider[] = [],
  ) {
    const aliases = new Set<string>();
    for (const definition of definitions) {
      const { id, name, description, effect, alias } = definition;
      if (
        !skillToolSchema.safeParse({
          id,
          name,
          description,
          effect,
          status: 'unavailable',
        }).success ||
        mcpToolIdSchema.safeParse(id).success ||
        /^skill_tool_mcp_[0-9a-f]{32}_v[1-9][0-9]{0,8}$/.test(alias) ||
        !isReadAlias(alias) ||
        aliases.has(alias) ||
        this.providers.has(id)
      )
        throw new ToolError('tool-invalid');
      aliases.add(alias);
      // Keep the reviewed ID, alias and handlers stable for later restores.
      this.providers.set(id, {
        id,
        name,
        description,
        effect,
        alias,
        input: definition.input.strict(),
        output: definition.output.strict(),
        inspect: definition.inspect.bind(definition),
        check: definition.check.bind(definition),
        query: definition.query.bind(definition),
      });
    }
  }

  // For historical pair verification only. Registration grants no access.
  registeredAlias(id: string): string | undefined {
    return this.providers.get(id)?.alias;
  }

  async list(
    userId: number,
    signal = new AbortController().signal,
  ): Promise<SkillToolList> {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(userId) || userId <= 0)
      throw new ToolError('tool-denied');
    const list: SkillTool[] = [];
    for (const provider of this.providers.values()) {
      const { id, name, description, effect } = provider;
      try {
        const status = await bounded(signal, ACCESS_MS, (s) =>
          provider.inspect(userId, s),
        );
        if (status !== 'hidden')
          list.push({ id, name, description, effect, status });
      } catch {
        signal.throwIfAborted();
        // Unknown visibility must not disclose the entry.
      }
    }
    return skillToolListSchema.parse({ list });
  }

  session(
    identity: Readonly<AgentIdentity>,
    reference: ModelReference,
    skills: AgentSkills,
    history: AgentHistory,
  ) {
    const model = Object.freeze({ ...reference });
    const entries = Array.from(this.providers.values(), (provider) =>
      createBinding(provider, identity, model, skills.canUseTool, history),
    );
    let activated = false;
    let active: typeof entries = [];
    let required: readonly string[] = [];
    let missing = false;
    let missingRequired = false;
    const status = () => {
      if (missingRequired) return { required: true, reason: 'disconnected' };
      const unavailable = active.find(
        (entry) => required.includes(entry.id) && !entry.visible(),
      );
      if (unavailable) return { required: true, reason: unavailable.status() };
      if (missing) return { required: false, reason: 'disconnected' };
      const optional = active.find((entry) => !entry.visible());
      if (optional) return { required: false, reason: optional.status() };
    };
    return {
      tools: entries.map((entry) => entry.tool),
      visible: (name: string) =>
        active.some((entry) => entry.tool.name === name && entry.visible()),
      async activate(
        { id, version, requires, optional }: SkillReference & SkillDependencies,
        signal: AbortSignal,
      ) {
        signal.throwIfAborted();
        if (activated) throw new ToolError('skill-unavailable');
        activated = true;
        required = requires;
        const declared = [...requires, ...optional];
        active = entries.filter((entry) => declared.includes(entry.id));
        missing = active.length !== declared.length;
        missingRequired = requires.some(
          (key) => !active.some((entry) => entry.id === key),
        );
        await Promise.all(
          active.map((entry) => entry.activate({ id, version }, signal)),
        );
        return status();
      },
      async refresh(signal: AbortSignal) {
        await Promise.all(active.map((entry) => entry.refresh(signal)));
        return status();
      },
    };
  }
}

type Availability = 'available' | Failure;
function createBinding(
  provider: ReadProvider,
  identity: Readonly<AgentIdentity>,
  reference: Readonly<ModelReference>,
  canUse: AgentSkills['canUseTool'],
  history: AgentHistory,
) {
  let scope: Scope | undefined;
  let bindingKey: string | undefined;
  let status: Availability = 'unavailable';
  let delivered = false;

  async function check(signal: AbortSignal): Promise<Access> {
    signal.throwIfAborted();
    const current = scope;
    if (!canUse || !current) return { ok: false, reason: 'denied' };
    try {
      const access = await bounded(signal, ACCESS_MS, async (s) => {
        if ((await canUse(current.skill, provider.id, s)) !== true)
          return { ok: false, reason: 'denied' } as const;
        s.throwIfAborted();
        if ((await provider.inspect(identity.userId, s)) !== 'available')
          return { ok: false, reason: 'denied' } as const;
        s.throwIfAborted();
        return provider.check(current, s);
      });
      if (access.ok === false && access.reason === 'denied')
        return { ok: false, reason: 'denied' };
      if (
        access.ok === true &&
        access.grant != null &&
        typeof access.bindingKey === 'string' &&
        access.bindingKey.trim()
      ) {
        if (bindingKey !== undefined && bindingKey !== access.bindingKey)
          return { ok: false, reason: 'denied' };
        return access;
      }
    } catch {
      signal.throwIfAborted();
    }
    return { ok: false, reason: 'unavailable' };
  }

  async function activate(
    { id, version }: SkillReference,
    signal: AbortSignal,
  ) {
    scope = Object.freeze({
      identity,
      skill: Object.freeze({ id, version }),
      id: provider.id,
      reference,
    });
    const access = await check(signal);
    signal.throwIfAborted();
    if (access.ok) {
      bindingKey = access.bindingKey;
      status = 'available';
    } else status = access.reason;
  }

  async function refresh(signal: AbortSignal) {
    signal.throwIfAborted();
    if (status === 'available') {
      const access = await check(signal);
      if (!access.ok) status = access.reason;
    }
    if (delivered && status !== 'available') throw new ToolError('tool-denied');
    return status;
  }

  function failure(reason: Failure | 'invalid' | 'timeout') {
    if (reason === 'invalid')
      return {
        ok: false,
        reason,
        fields: Object.keys(provider.input.shape),
        hint: 'Correct the business parameters using the declared schema or ask the user to clarify.',
      };
    status = reason === 'denied' ? 'denied' : 'unavailable';
    return {
      ok: false,
      reason,
      hint: 'No data available. Do not retry or invent numbers.',
    };
  }

  // Only the reviewed registration supplies this label. A remote service
  // must go through the separate MCP approval and attribution adapter.
  const display = { kind: 'tool', name: provider.name } as const;
  const canDisplay =
    provider.name !== SKILL_ACTIVITY &&
    provider.name !== RESOURCE_ACTIVITY &&
    !mcpToolIdSchema.safeParse(provider.id).success &&
    chatActivitySchema.safeParse({ ...display, status: 'running' }).success;
  async function refreshActivity(signal: AbortSignal) {
    if (!(await check(signal)).ok) throw new ToolError('tool-denied');
  }

  const tool: AgentTool = {
    ...(canDisplay && { reportsActivity: true }),
    name: provider.alias,
    description: provider.description,
    inputSchema: provider.input.strict(),
    enabled: true,
    readOnly: true,
    parallelKey: 'provider:' + provider.id,
    authorize: (current) => current === identity,
    available: () => status === 'available',
    async execute(args, current, signal, _charge, start) {
      if (current !== identity || status !== 'available' || !bindingKey)
        throw new ToolError('tool-denied');
      await start?.(
        { ...display, inputCount: Object.keys(args).length },
        refreshActivity,
      );
      // The activity may have waited on the client or storage. Obtain a new
      // grant at actual dispatch, never use the one from a visibility check.
      const access = await check(signal);
      if (!access.ok) return failure(access.reason);
      let response: Awaited<ReturnType<ReadProvider['query']>>;
      try {
        response = await bounded(signal, QUERY_MS, (s) =>
          provider.query(access.grant, Object.freeze(args), s),
        );
      } catch (error) {
        signal.throwIfAborted();
        return failure(
          error instanceof ToolError && error.reason === 'tool-timeout'
            ? 'timeout'
            : 'unavailable',
        );
      }
      if (response?.ok !== true) {
        if (response?.ok === false && response.reason === 'invalid')
          return failure('invalid');
        return failure(
          response?.reason === 'denied' ? 'denied' : 'unavailable',
        );
      }
      const parsed = provider.output.strict().safeParse(response.data);
      if (!parsed.success || !isDeepStrictEqual(parsed.data, response.data))
        return failure('unavailable');
      const json = z.json().safeParse(parsed.data);
      if (!json.success || !isDeepStrictEqual(json.data, parsed.data))
        return failure('unavailable');
      const confirmed = await check(signal);
      signal.throwIfAborted();
      if (!confirmed.ok) return failure(confirmed.reason);
      return { ok: true, data: json.data };
    },
    async record({ id: callId, args }, result, signal, activity) {
      if (!scope || !bindingKey) throw new ToolError('tool-denied');
      const outcome = JSON.parse(result) as
        | { ok: true; data: unknown }
        | { ok: false; reason: Exclude<RecordedCall['status'], 'ok'> };
      try {
        await history.recordCall(
          {
            id: provider.id,
            ...(activity && { activityId: activity.id }),
            name: provider.alias,
            callId,
            args: structuredClone(args),
            result,
            bindingKey,
            skill: scope.skill,
            status: outcome.ok ? 'ok' : outcome.reason,
          },
          signal,
        );
        signal.throwIfAborted();
        if (outcome.ok) delivered = true;
      } catch {
        throw new ToolError('tool-denied');
      }
      if (activity) {
        await activity.finish(
          outcome.ok
            ? {
                status: 'completed',
                resultBytes: Buffer.byteLength(JSON.stringify(outcome.data)),
              }
            : outcome.reason === 'denied'
              ? { status: 'denied' }
              : { status: 'failed', error: outcome.reason },
        );
      }
    },
  };
  return {
    id: provider.id,
    tool,
    activate,
    refresh,
    status: () => status,
    visible: () => status === 'available',
  };
}

export type ReadSession = ReturnType<ReadToolRegistry['session']>;
