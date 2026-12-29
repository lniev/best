import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import {
  type ChatActivityEntry,
  TODO_ACTIVITY,
  chatActivityPartSchema,
  mcpToolAlias,
  mcpToolIdSchema,
} from '@best/contracts';
import { z } from 'zod';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { ModelReference } from '../../admin/model/model-catalog.service.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import type { SkillService } from '../skill/skill.service.js';
import { isReadAlias, type ReadToolRegistry } from '../tool/read-gateway.js';
import { generationFence } from './generation-fence.js';
import {
  isPluginTurn,
  pluginMarker,
  modelHash,
  readEnvelope,
  envelopeSchema,
  type PluginEnvelope,
} from './plugin-chat-proof.js';
import {
  snapshotSeal,
  verifyRelease,
  releasedRecord,
  type HistoryServices,
  type PluginHistory,
  type PluginCallInput,
  type PluginTurnAuthority,
  type ReleasedPluginCall,
} from './plugin-history.js';
import type { PluginReadRegistration } from '../plugin/plugin-read-registry.js';
import type { PluginSession } from '../plugin/plugin-http.js';
import {
  skillSchema,
  toolSchema,
  sourceSchema,
  originSchema,
  callSchema,
  failureSchema,
  successSchema,
  proofSchema,
  type ProtectedRef,
  type ProtectedHistory,
} from './history-schema.js';
export type HistorySource = z.infer<typeof sourceSchema>;
export type HistoryOrigin = z.infer<typeof originSchema>;
type RegisteredTool = z.infer<typeof toolSchema>;
type Call = z.infer<typeof callSchema>;
type Proof = z.infer<typeof proofSchema>;
type Identity = { userId: number; conversationId: string; assistantId: string };
type Destination =
  { kind: 'display' } | { kind: 'model'; reference: Readonly<ModelReference> };
export const HISTORY_ACCESS = Symbol('HISTORY_ACCESS');

// Only the trusted adapter returns the current opaque scope, never a grant.
export type HistoryAccess = (
  scope: {
    identity: Readonly<Identity>;
    id: string;
    name: string;
    source: HistoryOrigin;
    destination: Destination;
  },
  signal: AbortSignal,
) => Promise<string | null>;

type McpReview = {
  key: string;
  name: string;
  service: string;
  connection: 'local' | 'remote';
  original: { toolHistory: unknown; mcpHistoryHash: string | null };
};
export type McpHistoryAccess = (
  scope: {
    identity: Identity;
    source: HistorySource;
    destination: Destination;
  },
  signal: AbortSignal,
) => Promise<McpReview | null>;

export type HistoryCall = {
  name: string;
  callId: string;
  args: Record<string, unknown>;
  result: string;
};
export type RecordedCall = HistoryCall & {
  activityId?: string;
  id: string;
  status: Call['status'];
  bindingKey: string;
} & (
    | { skill: z.infer<typeof skillSchema>; source?: never }
    | { source: HistoryOrigin; skill?: never }
  );

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function isMcp(source: RegisteredTool) {
  return mcpToolIdSchema.safeParse(source.id).success;
}

// Hash the parsed shape in schema order, independent of JSONB key order.
// A missing or truncated dependency must not become an ordinary answer.
function marker(proof: Proof) {
  return proof.inherited.some(isMcp) ||
    proof.calls.some((call) => isMcp(call.source))
    ? hash(JSON.stringify(proof))
    : null;
}
function originalCall(review: McpReview, source: HistorySource) {
  if (isPluginTurn(review.original.toolHistory)) {
    const proof = readEnvelope({ ...review.original, id: source.assistantId });
    return !!proof?.history?.personal.calls.some((c) =>
      isDeepStrictEqual(c.source, source),
    );
  }
  const parsed = proofSchema.safeParse(review.original.toolHistory);
  return (
    parsed.success &&
    parsed.data.assistantId === source.assistantId &&
    !!review.original.mcpHistoryHash &&
    marker(parsed.data) === review.original.mcpHistoryHash &&
    parsed.data.calls.some((call) => isDeepStrictEqual(call.source, source))
  );
}

// Scope the opaque grant to the exact original attempt and reviewed binding.
function bindingDigest(
  { userId, conversationId, assistantId }: Identity,
  { id, name, origin }: RegisteredTool,
  key: string,
) {
  return hash(
    JSON.stringify([
      userId,
      conversationId,
      assistantId,
      id,
      name,
      origin,
      key,
    ]),
  );
}

function pairHash(
  { name, callId, args, result }: HistoryCall,
  source: HistorySource,
) {
  return hash(JSON.stringify([source.bindingHash, name, callId, args, result]));
}

// Only a one-way correlation is retained. Neither the activity nor the
// invocation ID can be used as a grant or sent back to the other channel.
function activityHash(
  source: HistorySource,
  callId: string,
  activityId: string,
) {
  return hash(
    JSON.stringify([
      source.assistantId,
      source.bindingHash,
      callId,
      activityId,
    ]),
  );
}

// Labels produced only by the built-in runtime, carrying no argument proof.
const PUBLIC_TOOL_LABELS = new Set([
  '读取技能',
  '读取技能参考资料',
  '列出会话文件',
  '读取会话文件',
  '搜索会话文件',
  '生成文件',
  '操作电脑',
  '操作网页',
]);

export function hasOnlyPublicActivities(entries: readonly ChatActivityEntry[]) {
  return !!activitySources(entries, []);
}

function activitySources(
  entries: readonly ChatActivityEntry[],
  calls: readonly Call[],
) {
  const sources: HistorySource[] = [];
  for (const {
    part: { id, data },
  } of entries) {
    const matched = calls.filter(
      (call) =>
        call.activityHash &&
        call.activityHash === activityHash(call.source, call.callId, id),
    );
    // These reserved labels are produced only by the built-in runtime.
    // They carry no resource path, skill body, provider name or arguments.
    if (
      data.kind === 'reasoning-summary' ||
      data.kind === 'terminal' ||
      (data.kind === 'todo-list' && data.name === TODO_ACTIVITY) ||
      data.kind === 'subagent' ||
      (data.kind === 'tool' && PUBLIC_TOOL_LABELS.has(data.name))
    ) {
      if (matched.length) return;
      continue;
    }
    if (matched.length !== 1) return;
    const [call] = matched;
    const mcp = mcpToolIdSchema.safeParse(call.source.id);
    if (
      (data.kind === 'mcp') !== mcp.success ||
      (mcp.success && call.source.name !== mcpToolAlias(mcp.data)) ||
      (data.status === 'completed' && call.status !== 'ok') ||
      (data.status === 'denied' && call.status !== 'denied')
    )
      return;
    if (call.status !== 'ok') sources.push(call.source);
  }
  return sources;
}

function dependencies(proof: Proof, includeLiveActivities = false) {
  return [
    ...proof.inherited,
    ...proof.calls
      .filter(
        (call) =>
          call.status === 'ok' ||
          isMcp(call.source) ||
          (includeLiveActivities && !!call.activityHash),
      )
      .map((call) => call.source),
  ];
}

// Cache only within one projection, never across model steps or HTTP reads.
export function historyReader(
  userId: number,
  skills: Pick<SkillService, 'canUseSkillTool'>,
  access?: HistoryAccess,
  registry?: Pick<ReadToolRegistry, 'registeredAlias'>,
  destination: Destination = { kind: 'display' },
  signal: AbortSignal = new AbortController().signal,
  mcp?: McpHistoryAccess,
  plugin?: PluginHistory,
) {
  const checks = new Map<string, Promise<boolean>>();
  const labels = new Map<
    string,
    Pick<McpReview, 'name' | 'service' | 'connection'>
  >();
  function registered(tool: RegisteredTool) {
    if (isMcp(tool)) return !!mcp && tool.name === mcpToolAlias(tool.id);
    return (
      tool.origin.kind === 'skill' &&
      registry?.registeredAlias(tool.id) === tool.name
    );
  }
  async function check(
    conversationId: string,
    source: HistorySource,
    writing = false,
  ) {
    const { assistantId, origin, id, name, bindingHash } = source;
    if (!registered(source) || (!isMcp(source) && !access)) return false;
    const identity = { userId, conversationId, assistantId };
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    try {
      return await waitForOperation(timeout, async () => {
        if (
          origin.kind === 'skill' &&
          (await skills.canUseSkillTool(
            identity,
            origin.skill,
            id,
            'history',
          )) !== true
        )
          return false;
        timeout.throwIfAborted();
        if (isMcp(source)) {
          const review = await mcp?.(
            { identity, source, destination },
            timeout,
          );
          if (
            !review ||
            (!writing && !originalCall(review, source)) ||
            bindingDigest(identity, source, review.key) !== bindingHash
          )
            return false;
          const { name, service, connection } = review;
          labels.set(bindingHash, { name, service, connection });
          return true;
        }
        if (!access || source.modelId) return false;
        const key = await access(
          { identity, source: origin, id, name, destination },
          timeout,
        );
        return (
          typeof key === 'string' &&
          !!key.trim() &&
          registered(source) &&
          bindingDigest(identity, source, key) === bindingHash
        );
      });
    } catch {
      return false;
    }
  }
  function allows(conversationId: string, source: HistorySource) {
    const key = JSON.stringify([conversationId, source]);
    let result = checks.get(key);
    if (!result) {
      result = check(conversationId, source);
      checks.set(key, result);
    }
    return result;
  }
  async function readPersonal(
    conversationId: string,
    assistantId: string,
    raw: unknown,
    activities: readonly ChatActivityEntry[] = [],
    expectedMarker?: string | null,
  ) {
    if (raw == null) {
      if (expectedMarker != null || !hasOnlyPublicActivities(activities))
        return;
      return { calls: [], sources: [] };
    }
    const parsed = proofSchema.safeParse(raw);
    if (!parsed.success) return;
    const proof = parsed.data;
    if (
      marker(proof) !== (expectedMarker ?? null) ||
      proof.assistantId !== assistantId ||
      (!proof.calls.length && !proof.inherited.length) ||
      proof.inherited.some((s) => s.assistantId === assistantId) ||
      proof.calls.some(
        (call) =>
          call.source.assistantId !== assistantId ||
          (isMcp(call.source)
            ? !call.activityHash || !call.source.modelId
            : call.source.origin.kind !== 'skill'),
      ) ||
      new Set(proof.calls.map((call) => call.callId)).size !==
        proof.calls.length
    )
      return;
    const linked = activitySources(activities, proof.calls);
    if (!linked) return;
    const sources = [...dependencies(proof), ...linked];
    const checks = sources.map((source) => allows(conversationId, source));
    if (!(await Promise.all(checks)).every(Boolean)) return;
    for (const {
      part: { id, data },
    } of activities) {
      if (data.kind !== 'mcp') continue;
      const call = proof.calls.find(
        (item) =>
          item.activityHash === activityHash(item.source, item.callId, id),
      );
      const label = call && labels.get(call.source.bindingHash);
      if (
        !label ||
        data.name !== label.name ||
        data.service !== label.service ||
        data.connection !== label.connection
      )
        return;
    }
    return { calls: proof.calls, sources };
  }
  async function verify(
    conversationId: string,
    ref: ProtectedRef,
    expected?: {
      content: string;
      entries: readonly ChatActivityEntry[];
      question?: string;
    },
  ) {
    if (
      !plugin ||
      plugin.userId !== userId ||
      !isDeepStrictEqual(plugin.destination, destination)
    )
      throw new Error('History unavailable');
    return plugin.verify(
      conversationId,
      ref,
      async (turn, proof, entries) => {
        if (
          proof.calls.some(
            (c) =>
              isMcp(c.source) &&
              !entries.some(
                (e) =>
                  c.activityHash ===
                  activityHash(c.source, c.callId, e.part.id),
              ),
          )
        )
          return false;
        if (!proof.calls.length && !proof.inherited.length)
          return hasOnlyPublicActivities(entries);
        return !!(await readPersonal(
          conversationId,
          turn.assistantId,
          proof,
          entries,
          marker(proof),
        ));
      },
      expected,
    );
  }
  async function read(
    conversationId: string,
    assistantId: string,
    raw: unknown,
    activities: readonly ChatActivityEntry[] = [],
    expectedMarker?: string | null,
    content?: string,
    question?: string,
  ): Promise<
    | {
        calls: Call[];
        sources: HistorySource[];
        protectedRef?: ProtectedRef;
        pluginCalls?: ProtectedHistory['calls'];
      }
    | undefined
  > {
    if (!isPluginTurn(raw))
      return readPersonal(
        conversationId,
        assistantId,
        raw,
        activities,
        expectedMarker,
      );
    if (
      !expectedMarker ||
      content === undefined ||
      !readEnvelope({
        id: assistantId,
        toolHistory: raw,
        mcpHistoryHash: expectedMarker,
      })?.history?.seal
    )
      return;
    try {
      const protectedRef = { assistantId, marker: expectedMarker };
      const history = await verify(conversationId, protectedRef, {
        content,
        entries: activities,
        question,
      });
      return {
        calls: history.personal.calls,
        sources: [],
        protectedRef,
        pluginCalls: history.calls,
      };
    } catch {
      return;
    }
  }
  return {
    read,
    verify,
    revoked: () => plugin?.revoked() ?? Promise.resolve(new Set<string>()),
    allows,
    registered,
    checkWrite: (conversationId: string, source: HistorySource) =>
      check(conversationId, source, true),
  };
}

export function toolHistory(
  db: Prisma.TransactionClient,
  identity: Identity,
  reader: (signal: AbortSignal) => ReturnType<typeof historyReader>,
  modelId?: string,
  options?: {
    reference: ModelReference;
    question: string;
    signal: AbortSignal;
    runOwner?: string;
    resume?: {
      toolHistory: unknown;
      mcpHistoryHash: string | null;
      activities: readonly ChatActivityEntry[];
    };
    plugin?: {
      initial: PluginEnvelope;
      select(
        linkId: string,
        signal: AbortSignal,
      ): Promise<{ registration: PluginReadRegistration }>;
      services: HistoryServices;
      session: PluginSession;
      authority: PluginTurnAuthority;
    };
  },
) {
  const { userId, conversationId, assistantId } = identity;
  let proof: Proof = { version: 2, assistantId, inherited: [], calls: [] };
  const turn = { conversationId, assistantId };
  const plugin = options?.plugin;
  const receipts: ReleasedPluginCall[] = [];
  let envelope = plugin?.initial;
  let releaseFailed = false;
  let stored: string | null = envelope ? JSON.stringify(envelope) : null;
  let priorMarker: string | null = envelope ? pluginMarker(envelope) : null;

  const resumeSnapshot = options?.resume && structuredClone(options.resume);
  if (resumeSnapshot && plugin) throw new Error('Plugin history unavailable');
  // Snapshot the caller's input before any mutation of the local `proof`.
  if (resumeSnapshot) {
    if (isPluginTurn(resumeSnapshot.toolHistory))
      throw new Error('Plugin history unavailable');
    if (resumeSnapshot.toolHistory != null) {
      const parsed = proofSchema.safeParse(resumeSnapshot.toolHistory);
      if (
        !parsed.success ||
        parsed.data.assistantId !== assistantId ||
        marker(parsed.data) !== (resumeSnapshot.mcpHistoryHash ?? null)
      )
        throw new Error('Invalid tool history');
      proof = parsed.data;
      stored = JSON.stringify(parsed.data);
      priorMarker = marker(parsed.data);
    } else if (
      resumeSnapshot.mcpHistoryHash !== null ||
      !hasOnlyPublicActivities(resumeSnapshot.activities)
    ) {
      throw new Error('Invalid tool history');
    }
  }

  function fields(): ProtectedHistory {
    if (!options) throw new Error('Missing model');
    return (
      envelope?.history ?? {
        personal: proof,
        calls: [],
        inherited: [],
        modelHash: modelHash(options.reference),
      }
    );
  }
  // Register dependencies BEFORE returning data to the graph. Every later
  // partial, terminal or stale-recovery update preserves this column.
  async function save(
    next: Proof,
    signal: AbortSignal,
    history = envelope ? fields() : undefined,
  ) {
    signal.throwIfAborted();
    const parsed = proofSchema.parse(next);
    if (envelope?.history?.seal) throw new Error('History sealed');
    const updated = history
      ? envelopeSchema.parse({
          version: 3,
          assistantId,
          ...(envelope?.admission && { admission: envelope.admission }),
          history: { ...history, personal: parsed },
        })
      : undefined;
    const value = JSON.stringify(updated ?? parsed);
    const nextMarker = updated ? pluginMarker(updated) : marker(parsed);
    const count = await db.$executeRaw`
      UPDATE messages m SET tool_history = ${value}::jsonb, mcp_history_hash = ${nextMarker}
      FROM conversations c
      WHERE m.id = ${assistantId}::uuid AND m.conversation_id = ${conversationId}::uuid
        AND m.role = 'assistant' AND m.status = 'generating'
        AND c.id = m.conversation_id AND c.user_id = ${userId} AND c.deleted_at IS NULL
        AND m.tool_history IS NOT DISTINCT FROM ${stored}::jsonb
        AND m.mcp_history_hash IS NOT DISTINCT FROM ${priorMarker}::text
        ${generationFence(options?.runOwner)}
    `;
    if (count !== 1) throw new Error('Generation history changed');
    stored = value;
    priorMarker = nextMarker;
    envelope = updated;
    proof = next;
    signal.throwIfAborted();
  }

  async function refresh(signal: AbortSignal) {
    if (envelope && options) signal = AbortSignal.any([signal, options.signal]);
    signal.throwIfAborted();
    const current = reader(signal);
    if (releaseFailed) throw new Error('Plugin history unavailable');
    if (envelope && options) {
      const row = await db.message.findFirst({
        where: {
          id: assistantId,
          conversationId,
          role: 'assistant',
          conversation: { userId, deletedAt: null },
        },
        select: { id: true, toolHistory: true, mcpHistoryHash: true },
      });
      if (!row || row.mcpHistoryHash !== priorMarker || !readEnvelope(row))
        throw new Error('History changed');
      for (const ref of fields().inherited)
        await current.verify(conversationId, ref);
      if (plugin && envelope.admission) {
        // Unused selections are not released calls. While generating, keep
        // checking their original link before exposing tools to the model.
        for (const link of envelope.admission.selection.tools) {
          if (receipts.some((r) => r.scope.pin.linkId === link.linkId))
            continue;
          const { registration } = await plugin.select(link.linkId, signal);
          try {
            registration.assertLive();
          } finally {
            registration.unregister();
          }
        }
        for (const receipt of receipts)
          await verifyRelease(
            plugin.services,
            plugin.session,
            { turn, reference: options.reference },
            receipt,
            signal,
          );
      }
    }
    // A linked failure can still disclose the name and approval state of a
    // tool. Unlinked, fixed errors retain the original plain-text behaviour.
    const checks = dependencies(proof, true).map((source) =>
      current.allows(conversationId, source),
    );
    if (!(await Promise.all(checks)).every(Boolean))
      throw new Error('History unavailable');
    signal.throwIfAborted();
  }

  async function recordCall(call: RecordedCall, signal: AbortSignal) {
    signal.throwIfAborted();
    let result: unknown;
    try {
      result = JSON.parse(call.result);
    } catch {
      throw new Error('Invalid tool history');
    }
    const failure = failureSchema.safeParse(result);
    const tool = toolSchema.safeParse({
      id: call.id,
      name: call.name,
      origin:
        'source' in call ? call.source : { kind: 'skill', skill: call.skill },
    });
    const current = reader(signal);
    if (
      ('source' in call && 'skill' in call) ||
      !tool.success ||
      envelope?.admission?.selection.tools.some(
        (t) => t.toolId.split('@')[0] === tool.data.id.split('@')[0],
      ) ||
      (isMcp(tool.data) &&
        (!('source' in call) || !call.activityId || !modelId)) ||
      !current.registered(tool.data) ||
      typeof call.bindingKey !== 'string' ||
      !call.bindingKey.trim() ||
      (call.status === 'ok'
        ? !successSchema.safeParse(result).success
        : !failure.success || failure.data.reason !== call.status) ||
      proof.calls.some(
        (item) =>
          item.callId === call.callId ||
          item.activityHash ===
            activityHash(item.source, item.callId, call.callId),
      )
    )
      throw new Error('Invalid tool history');
    const { activityId } = call;
    if (
      activityId !== undefined &&
      (!chatActivityPartSchema.shape.id.safeParse(activityId).success ||
        activityId === assistantId ||
        activityId === call.callId ||
        proof.calls.some((item) => item.callId === activityId) ||
        proof.calls.some(
          (item) =>
            item.activityHash ===
            activityHash(item.source, item.callId, activityId),
        ))
    )
      throw new Error('Invalid tool history');
    const source: HistorySource = {
      assistantId,
      ...tool.data,
      bindingHash: bindingDigest(identity, tool.data, call.bindingKey),
      ...(isMcp(tool.data) && { modelId }),
    };
    const entry = callSchema.parse({
      callId: call.callId,
      source,
      status: call.status,
      at: new Date().toISOString(),
      pairHash: pairHash(call, source),
      ...(activityId && {
        activityHash: activityHash(source, call.callId, activityId),
      }),
    });
    if (
      (entry.status === 'ok' || isMcp(source)) &&
      !(await current.checkWrite(conversationId, source))
    )
      throw new Error('History unavailable');
    await save({ ...proof, calls: [...proof.calls, entry] }, signal);
  }

  async function inherit(
    sources: HistorySource[],
    signal: AbortSignal,
    refs: ProtectedRef[],
  ) {
    signal.throwIfAborted();
    const unique = new Map(
      proof.inherited.map((source) => [JSON.stringify(source), source]),
    );
    for (const source of sources) unique.set(JSON.stringify(source), source);
    const next = { ...proof, inherited: [...unique.values()] };
    if (refs.length) {
      const history = fields();
      const all = new Map(
        history.inherited.map((ref) => [ref.assistantId, ref]),
      );
      for (const ref of refs) {
        if (
          all.has(ref.assistantId) &&
          all.get(ref.assistantId)?.marker !== ref.marker
        )
          throw new Error('History changed');
        all.set(ref.assistantId, ref);
      }
      await save(next, signal, { ...history, inherited: [...all.values()] });
      await refresh(signal);
    } else if (unique.size !== proof.inherited.length) await save(next, signal);
  }
  // Parallel tools may finish in the opposite order. Serialize the proof
  // mutations so each append checks the last committed version, not a stale copy.
  let tail = Promise.resolve();
  function enqueue(operation: () => Promise<void>) {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  }
  return {
    refresh,
    async verifyResumeCalls(
      this: void,
      calls: readonly HistoryCall[],
      signal: AbortSignal,
    ): Promise<void> {
      signal.throwIfAborted();
      if (!resumeSnapshot) throw new Error('History unavailable');
      const current = reader(signal);
      const verified = await current.read(
        conversationId,
        assistantId,
        resumeSnapshot.toolHistory,
        resumeSnapshot.activities,
        resumeSnapshot.mcpHistoryHash,
      );
      if (
        !verified ||
        verified.protectedRef ||
        verified.pluginCalls ||
        verified.calls.some(
          (call) =>
            call.activityHash &&
            !resumeSnapshot.activities.some(
              ({ part }) =>
                activityHash(call.source, call.callId, part.id) ===
                call.activityHash,
            ),
        )
      )
        throw new Error('History unavailable');
      const aliases = calls.filter((call) => isReadAlias(call.name));
      if (
        aliases.length !== verified.calls.length ||
        new Set(aliases.map((call) => call.callId)).size !== aliases.length
      )
        throw new Error('History unavailable');
      const allowed = await reusableCalls(
        current,
        conversationId,
        aliases,
        verified.calls,
      );
      if (!allowed || allowed.length !== verified.calls.length)
        throw new Error('History unavailable');
      signal.throwIfAborted();
    },
    recordCall(this: void, call: RecordedCall, signal: AbortSignal) {
      const snapshot = structuredClone(call);
      return enqueue(() => recordCall(snapshot, signal));
    },
    inherit(
      sources: HistorySource[],
      signal: AbortSignal,
      refs: ProtectedRef[] = [],
    ) {
      const copy = structuredClone({ sources, refs });
      return enqueue(() => inherit(copy.sources, signal, copy.refs));
    },
    protected: () => !!envelope,
    async seal(content: string, entries: ChatActivityEntry[]) {
      await enqueue(async () => {
        if (!envelope || !options) return;
        await refresh(options.signal);
        for (const receipt of receipts) {
          const entry = entries.find((e) => e.part.id === receipt.activityId);
          if (
            !entry ||
            entry.part.data.kind !== 'mcp' ||
            entry.part.data.status !== 'completed' ||
            entry.part.data.connection !== 'remote'
          )
            throw new Error('Missing plugin activity');
        }
        const seal = snapshotSeal(
          userId,
          turn,
          options.question,
          content,
          entries,
        );
        await save(proof, options.signal, { ...fields(), seal });
      });
      return priorMarker;
    },
    recordPluginCall(
      this: void,
      ticket: object,
      input: PluginCallInput,
      signal: AbortSignal,
    ) {
      const call = structuredClone(input);
      return enqueue(async () => {
        signal.throwIfAborted();
        if (
          releaseFailed ||
          !plugin ||
          !options ||
          !envelope?.admission ||
          envelope.history?.seal
        )
          throw new Error('Plugin history unavailable');
        const release = plugin.authority.take(ticket);
        if (!release) throw new Error('Plugin history unavailable');
        const receipt = {
          ...release,
          signal: release.signal,
          scope: structuredClone(release.scope),
          assertLive: () => release.assertLive(),
        };
        const record = releasedRecord(receipt, call);
        const linked = AbortSignal.any([
          signal,
          options.signal,
          receipt.signal,
        ]);
        await verifyRelease(
          plugin.services,
          plugin.session,
          { turn, reference: options.reference },
          receipt,
          linked,
          call,
        );
        const history = fields();
        await save(proof, linked, {
          ...history,
          calls: [...history.calls, record],
        });
        receipts.push(receipt);
        await refresh(linked);
      }).catch((error: unknown) => {
        releaseFailed = true;
        throw error;
      });
    },
  };
}

export async function reusableCalls(
  reader: ReturnType<typeof historyReader>,
  conversationId: string,
  calls: readonly HistoryCall[],
  records: readonly Call[],
) {
  const ids: string[] = [];
  for (const call of calls) {
    const record = records.find((item) => item.callId === call.callId);
    if (
      !record ||
      calls.filter((item) => item.callId === call.callId).length !== 1 ||
      call.name !== record.source.name ||
      pairHash(call, record.source) !== record.pairHash
    )
      return;
    if (!(await reader.allows(conversationId, record.source))) continue;
    ids.push(call.callId);
  }
  return ids;
}
