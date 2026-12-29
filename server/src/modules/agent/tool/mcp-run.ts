import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { Injectable } from '@nestjs/common';
import {
  mcpSelectionSchema,
  mcpToolIdSchema,
  mcpToolSchema,
  type McpSelection,
  type SkillDependencies,
} from '@best/contracts';
import {
  describeTool,
  restoreTool,
  type DiscoveredTool,
} from '@best/mcp-client';
import { PrismaService } from '../../../database/prisma.service.js';
import {
  McpApprovalService,
  type ApprovalLogin,
} from '../mcp/approval/index.js';
import {
  McpCatalogService,
  type CatalogBinding,
  type CatalogOwner,
  type CatalogSelection,
  type CatalogSource,
} from '../mcp/catalog/index.js';
import type { DeviceTurn } from '../mcp/device/index.js';
import type { ModelReference } from '../model/model.service.js';
import type { AgentHistory } from '../runtime/conversation-state.js';
import type { AgentSkills, SkillReference } from '../runtime/skill-session.js';
import { type AgentIdentity, ToolError } from '../runtime/tool-policy.js';
import { waitForOperation } from '../runtime/wait-for-operation.js';
import { parseMetadata } from '../skill/skill-package.js';
import { pluginToolPlan } from '../conversation/plugin-chat-proof.js';
import type { PluginChatRun } from './plugin-chat-run.js';
import { createMcpTool, supportsApproval, type McpScope } from './mcp-tool.js';

export type McpChatContext = Readonly<{
  login: ApprovalLogin;
  signal: AbortSignal;
  runOwner?: string;
  claim?: (assistantId: string, signal: AbortSignal) => Promise<DeviceTurn>;
  lifecycle?: { detach(): boolean; close(): void };
}>;

// Only the server's authenticated discovery path may issue a declaration.
// Never use these validators as a live transport handle: Q and X2 still
// recheck the exact definition and require both decisions for every call.
export async function loadMcpDefinition(
  catalog: McpCatalogService,
  owner: CatalogOwner,
  binding: CatalogBinding,
  signal: AbortSignal,
): Promise<DiscoveredTool | null> {
  signal.throwIfAborted();
  const { tool, wireName, definitionHash, bindingKey } = binding;
  if (
    !mcpToolSchema.safeParse(tool).success ||
    tool.status !== 'available' ||
    tool.effect !== 'read' ||
    tool.transport !== (owner.device ? 'stdio' : 'streamable-http')
  )
    return null;
  const current = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  try {
    return await waitForOperation(current, async () => {
      const found = await catalog.definition(
        owner,
        tool.id,
        bindingKey,
        current,
      );
      current.throwIfAborted();
      if (
        !found ||
        found.wireName !== wireName ||
        found.definitionHash !== definitionHash
      )
        return null;
      // Recompile only the stored publication. Never trust a supplied Zod
      // object or pass a restored declaration to the live MCP transport.
      const publication = {
        wireName,
        definitionHash,
        declaration: found.declaration,
      };
      const schema = restoreTool(publication);
      if (
        !schema ||
        schema.wireName !== wireName ||
        schema.definitionHash !== definitionHash
      )
        return null;
      const display = describeTool(publication);
      if (
        tool.name !== display.name ||
        tool.description !== display.description
      )
        return null;
      // A stale service revision or a disabled tool must not enter a new run
      // even if the same definition is still enabled on another connection.
      return isDeepStrictEqual(
        await catalog.resolve(owner, tool.id, current),
        binding,
      )
        ? schema
        : null;
    });
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

type Activation = SkillReference & SkillDependencies;
type Context = {
  plugin?: PluginChatRun;
  login: ApprovalLogin;
  device?: DeviceTurn;
  selection?: McpSelection;
  reference: ModelReference;
  skills?: AgentSkills;
  history: AgentHistory;
};
export type McpSession = NonNullable<
  Awaited<ReturnType<McpRunService['open']>>
>;
function deny(): never {
  throw new ToolError('tool-denied');
}

@Injectable()
export class McpRunService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: McpCatalogService,
    private readonly approvals: McpApprovalService,
  ) {}

  // The graph needs its possible tool names up front. Read only metadata for
  // shortlisted, owned current versions. This list is never an activation.
  private async dependencies(userId: number, skills: AgentSkills | undefined) {
    const ids = new Set<string>();
    if (!skills) return ids;
    const refs = skills.mode === 'fixed' ? [skills.skill] : skills.candidates;
    if (refs.length > 10) throw new ToolError('skill-limit');
    const rows = await this.prisma.personalSkill.findMany({
      where: {
        userId,
        deletedAt: null,
        OR: refs.map(({ id, version }) => ({ id, version })),
        current: {
          enabled: true,
          ...(skills.mode === 'auto' && { autoTrigger: true }),
        },
      },
      select: { current: { select: { packageMetadata: true } } },
    });
    for (const { current } of rows) {
      const { requires = [], optional = [] } = parseMetadata(
        current.packageMetadata,
      );
      for (const id of [...requires, ...optional])
        if (mcpToolIdSchema.safeParse(id).success) ids.add(id);
    }
    return ids;
  }

  private async current(
    { identity, login, reference }: McpScope,
    signal: AbortSignal,
  ) {
    const { userId, assistantId, conversationId } = identity;
    const { id, providerId, modelKey, maxOutputTokens } = reference;
    signal.throwIfAborted();
    const row = await this.prisma.message.findFirst({
      where: {
        id: assistantId,
        conversationId,
        role: 'assistant',
        status: 'generating',
        conversation: {
          userId,
          deletedAt: null,
          user: {
            isActive: true,
            authSessions: {
              some: {
                id: login.sessionId,
                userId,
                revokedAt: null,
                expiresAt: { gt: new Date() },
              },
            },
          },
          model: {
            id,
            providerId,
            modelKey,
            maxOutputTokens,
            enabled: true,
            OR: [
              { scope: 'all' },
              { scope: 'selected', users: { some: { userId } } },
            ],
          },
        },
      },
      select: { id: true },
    });
    signal.throwIfAborted();
    if (!row || row.id !== assistantId) deny();
  }

  async open(
    identity: Readonly<AgentIdentity>,
    context: Context,
    signal: AbortSignal,
  ) {
    const { userId } = identity;
    const { skills, selection, device, history } = context;
    if (
      context.login.userId !== userId ||
      !z.uuidv4().safeParse(context.login.sessionId).success ||
      (device &&
        (device.owner.userId !== userId ||
          !device.owner.device ||
          device.signal.aborted))
    )
      deny();
    const direct = new Set(
      selection === undefined
        ? []
        : mcpSelectionSchema.parse(selection).toolIds,
    );
    const candidates = await this.dependencies(userId, skills);
    const { plugin } = context;
    if (!direct.size && !candidates.size && !plugin) return;
    const scope: McpScope = {
      identity,
      login: Object.freeze({ ...context.login }),
      reference: Object.freeze({ ...context.reference }),
      history,
      approvals: this.approvals,
      plugin,
    };
    await this.current(scope, signal);
    const entries = new Map<string, ReturnType<McpRunService['entry']>>();
    const pluginTools: ReturnType<typeof createMcpTool>[] = [];
    const reserved = new Set<string>();
    if (plugin) {
      const plan = pluginToolPlan(plugin.generation.pluginSelection, selection);
      for (const link of plan.plugin) {
        const selected = await plugin.select(link.linkId);
        signal.throwIfAborted();
        const { binding } = selected;
        if (
          binding.tool.id !== link.toolId ||
          binding.tool.transport !== 'streamable-http'
        )
          deny();
        const schema = await loadMcpDefinition(
          this.catalog,
          { userId },
          binding,
          signal,
        );
        if (!schema) deny();
        const refresh = (s: AbortSignal) => plugin.verify(selected, s);
        pluginTools.push(
          createMcpTool(scope, {
            binding,
            schema,
            refresh,
            visible: () => !selected.registration.signal.aborted,
            async admitted(s) {
              await refresh(s);
              return selected;
            },
            disable: () => selected.registration.cancel(),
          }),
        );
        reserved.add(link.toolId.split('@')[0]);
      }
    }
    for (const id of new Set([...direct, ...candidates])) {
      // A shortlist is not an activation. Never pre-register a second route
      // under the same model alias. Reject the conflict on actual activation.
      if (reserved.has(id.split('@')[0])) continue;
      signal.throwIfAborted();
      const local = device?.directory.tools.list.find((tool) => tool.id === id);
      const binding =
        local && device
          ? await device.resolve(id, signal)
          : await this.catalog.resolve({ userId }, id, signal);
      if (
        !binding ||
        binding.tool.id !== id ||
        binding.tool.status !== 'available' ||
        binding.tool.effect !== 'read'
      )
        continue;
      if (local) {
        if (
          !device ||
          !supportsApproval(device) ||
          binding.tool.transport !== 'stdio' ||
          !isDeepStrictEqual(binding.tool, local) ||
          device.directory.protocolVersion !== binding.protocolVersion
        )
          continue;
      } else if (binding.tool.transport !== 'streamable-http') continue;
      const channel = local ? device : undefined;
      const schema = await loadMcpDefinition(
        this.catalog,
        channel?.owner ?? { userId },
        binding,
        signal,
      );
      if (!schema) continue;
      entries.set(id, this.entry(scope, binding, schema, skills, channel));
    }
    return {
      tools: [...Array.from(entries.values(), (e) => e.tool), ...pluginTools],
      visible: (name: string) =>
        pluginTools.some((t) => t.name === name && t.available?.()) ||
        Array.from(entries.values()).some(
          (e) => e.tool.name === name && e.visible(),
        ),
      async refresh(activation: Activation | undefined, s: AbortSignal) {
        if (plugin)
          pluginToolPlan(
            plugin.generation.pluginSelection,
            selection,
            activation,
          );
        const required =
          activation?.requires.filter(
            (id) => mcpToolIdSchema.safeParse(id).success,
          ) ?? [];
        const optional =
          activation?.optional.filter(
            (id) => mcpToolIdSchema.safeParse(id).success,
          ) ?? [];
        const declared = new Set([...required, ...optional]);
        for (const [id, entry] of entries) {
          const source: CatalogSource | undefined =
            activation && declared.has(id)
              ? {
                  kind: 'skill',
                  skill: { id: activation.id, version: activation.version },
                }
              : direct.has(id)
                ? { kind: 'direct' }
                : undefined;
          // For an automatic shortlist the model may still choose read_skill
          // alone. Defer only an ambiguous direct proof until actual dispatch,
          // so N can preserve the stronger skill origin if it is activated.
          const ambiguous =
            !activation && skills?.mode === 'auto' && candidates.has(id);
          await entry.prepare(source, ambiguous, s);
        }
        const missing = (id: string) => !entries.get(id)?.visible();
        if (required.some(missing) || [...direct].some(missing))
          return { required: true, reason: 'unavailable' };
        if (optional.some(missing))
          return { required: false, reason: 'unavailable' };
      },
    };
  }

  private entry(
    scope: McpScope,
    binding: CatalogBinding,
    schema: DiscoveredTool,
    skills?: AgentSkills,
    device?: DeviceTurn,
  ) {
    const { userId, conversationId, assistantId } = scope.identity;
    const turn = { conversationId, assistantId };
    const owner = device?.owner ?? { userId };
    const toolId = binding.tool.id;
    const { bindingKey } = binding;
    let proof: CatalogSelection | undefined;
    let source: CatalogSource | undefined;
    let disabled = false;
    let visible = false;
    let used = false;
    const verify = async (s: AbortSignal) => {
      if (!source || device?.signal.aborted) deny();
      await this.current(scope, s);
      if (
        source.kind === 'skill' &&
        (await skills?.canUseTool?.(source.skill, toolId, s)) !== true
      )
        deny();
      if (
        device &&
        !isDeepStrictEqual(await device.resolve(toolId, s), binding)
      )
        deny();
      if (proof) {
        if (
          !isDeepStrictEqual(proof.source, source) ||
          (await this.catalog.historyBinding(
            owner,
            turn,
            toolId,
            source,
            s,
          )) !== bindingKey
        )
          deny();
      } else if (
        !isDeepStrictEqual(
          await this.catalog.resolve(owner, toolId, s),
          binding,
        )
      )
        deny();
      s.throwIfAborted();
    };
    const refresh = (signal: AbortSignal) => {
      const s = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
      return waitForOperation(s, () => verify(s));
    };
    const admit = async (s: AbortSignal) => {
      if (!source) deny();
      if (!proof) {
        await refresh(s);
        const item = { source, toolId, bindingKey };
        await this.catalog.recordSelection(owner, turn, [item], s);
        proof = item;
      }
      await refresh(s);
      return proof;
    };
    const access = {
      binding,
      schema,
      device,
      visible: () => visible && !disabled,
      disable() {
        disabled = true;
      },
      refresh,
      async admitted(s: AbortSignal) {
        if (!visible || disabled) deny();
        used = true;
        return admit(s);
      },
    };
    return {
      tool: createMcpTool(scope, access),
      visible: access.visible,
      async prepare(
        origin: CatalogSource | undefined,
        ambiguous: boolean,
        s: AbortSignal,
      ) {
        visible = false;
        // Never reinterpret an earlier direct invocation as skill authority.
        if (proof && !isDeepStrictEqual(proof.source, origin)) deny();
        if (!origin || disabled) return;
        source = origin;
        try {
          if (ambiguous) await refresh(s);
          else await admit(s);
          visible = true;
        } catch {
          s.throwIfAborted();
          if (used) deny();
          disabled = true;
        }
      },
    };
  }
}
