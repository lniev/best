import { ApiError } from "@best/api-client";
import {
  pluginReadAtSchema,
  pluginReadDeclarationSchema,
  type PluginCatalogSnapshotV2,
  type PluginReadAt,
  type PluginReadLink,
  type PluginReadOptions,
  type PluginReadPick,
} from "@best/contracts";
import type { PluginApi } from "../_lib/plugin-api";
import { freezePluginSnapshot } from "../_lib/plugin-import";
import { PLUGIN_LEASE_MS } from "./use-workspace-plugin-catalog";

type BindingApi = Pick<
  PluginApi,
  "listPluginReadOptions" | "bindPluginReadTool" | "unbindPluginReadTool"
>;
export type BoundPluginTool = Readonly<{
  link: PluginReadLink;
  connectionId: string;
  serviceId: string;
  service: string;
  name: string;
  origin: string;
  hasCredential: boolean;
}>;
type Lifetime = { signal: AbortSignal; current(): boolean };
export type PluginToolSources = Readonly<
  Lifetime & {
    at: PluginReadAt;
    sidebarView: string | null;
    tools: readonly BoundPluginTool[];
  }
>;
export type LoadPluginToolSources = (
  at: PluginReadAt,
  signal: AbortSignal,
) => Promise<PluginToolSources>;
export type BindingSnapshot = Lifetime & {
  options: PluginReadOptions;
  save(
    ref: string,
    toolId: string | null,
  ): Promise<{ view: BindingSnapshot; notice: string }>;
};
export type PluginBindings = {
  sources: LoadPluginToolSources;
  open(at: PluginReadAt, signal: AbortSignal): Promise<BindingSnapshot>;
};

function stale(): never {
  throw new Error("工具来源已变化，请重新核对。");
}

export function pluginToolTarget(options: PluginReadOptions, toolId: string) {
  for (const { connection, origin, tools } of options.candidates) {
    const tool = tools.list.find((t) => t.id === toolId);
    if (tool)
      return {
        connectionId: connection.connectionId,
        serviceId: connection.serviceId,
        service: connection.label,
        name: tool.name,
        origin,
        hasCredential: connection.hasCredential,
      };
  }
  return stale();
}

// Only an existing member can authorize a switch for the whole slot.
export function bindingPlan(
  options: PluginReadOptions,
  ref: string,
  toolId: string | null,
) {
  const { declaration, links } = options;
  const requested = declaration.tools.find((t) => t.id === ref);
  const old = links.find((l) => l.ref === ref);
  if (!requested || old?.toolId === toolId) return;
  if (toolId === null)
    return old
      ? { affected: [old], pick: null, linkId: old.linkId }
      : undefined;
  const slot = links.filter((l) =>
    declaration.tools.some(
      (t) => t.id === l.ref && t.binding === requested.binding,
    ),
  );
  const target = pluginToolTarget(options, toolId);
  const switching =
    slot.length > 0 &&
    pluginToolTarget(options, slot[0].toolId).connectionId !==
      target.connectionId;
  if (target.name !== requested.name || (switching && !old)) return;
  const affected = switching ? slot : old ? [old] : [];
  const tool = options.candidates.find(
    (c) => c.connection.connectionId === target.connectionId,
  )!;
  const pick: PluginReadPick = {
    ref,
    toolId,
    connectionId: target.connectionId,
    expectedRevision: tool.connection.revision,
    expectedLinkId: old?.linkId ?? null,
    ...(switching && slot.length > 1
      ? { expectedSlotLinkIds: slot.map((l) => l.linkId) }
      : {}),
  };
  return { affected, pick };
}

export function createPluginBindings(
  api: BindingApi,
  login: AbortSignal,
  catalog: () => PluginCatalogSnapshotV2 | null,
  notify: () => void,
) {
  let generation = new AbortController();
  // Keep only live readers. A newer check that finds a different set of
  // links must retire earlier choices, even without a catalog version bump.
  type Reader = { id: string; controller: AbortController; links?: string };
  const readers = new Set<Reader>();
  function retire(id: string, replacement?: Reader) {
    for (const reader of [...readers]) {
      if (reader === replacement) break;
      if (
        reader.id === id &&
        (!replacement || reader.links !== replacement.links)
      )
        reader.controller.abort();
    }
  }
  const writing = new Set<string>();
  function invalidate() {
    const prior = generation;
    generation = new AbortController();
    prior.abort();
  }

  async function open(
    input: PluginReadAt,
    owner: AbortSignal,
  ): Promise<BindingSnapshot> {
    const at = pluginReadAtSchema.parse(input);
    const { installationId: id, ...target } = at;
    const snapshot = catalog();
    const item = snapshot?.list.find((row) => row.installationId === id);
    if (
      !item ||
      !("source" in item) ||
      !item.enabled ||
      item.removing ||
      !item.readDeclaration ||
      item.version !== target.expectedVersion ||
      item.revisionId !== target.expectedRevisionId ||
      writing.has(id)
    )
      stale();
    const reader: Reader = { id, controller: new AbortController() };
    const lifetime = AbortSignal.any([login, owner, generation.signal]);
    const signal = AbortSignal.any([
      lifetime,
      reader.controller.signal,
      AbortSignal.timeout(PLUGIN_LEASE_MS),
    ]);
    const start = Date.now();
    function current() {
      const age = Date.now() - start;
      return (
        !signal.aborted &&
        age >= 0 &&
        age < PLUGIN_LEASE_MS &&
        catalog() === snapshot
      );
    }
    if (!current()) stale();
    readers.add(reader);
    signal.addEventListener("abort", () => readers.delete(reader), {
      once: true,
    });
    let options: PluginReadOptions;
    try {
      options = freezePluginSnapshot(
        await api.listPluginReadOptions(id, target, signal),
      );
      if (
        !current() ||
        options.sidebarView !== item.sidebarView ||
        JSON.stringify(options.declaration) !==
          JSON.stringify(
            pluginReadDeclarationSchema.parse(item.readDeclaration),
          )
      )
        stale();
      reader.links = JSON.stringify(
        options.links.map((link) => JSON.stringify(link)).sort(),
      );
      retire(id, reader);
    } catch (error) {
      if (!signal.aborted) retire(id, reader);
      reader.controller.abort();
      throw error;
    }

    async function save(ref: string, toolId: string | null) {
      if (!current() || writing.has(id)) stale();
      const plan = bindingPlan(options, ref, toolId);
      if (!plan) stale();
      writing.add(id);
      retire(id);
      let result: PluginReadLink | null | undefined;
      let rejection: string | undefined;
      let attempted = false;
      try {
        if (lifetime.aborted || catalog() !== snapshot) stale();
        attempted = true;
        result = plan.pick
          ? await api.bindPluginReadTool(
              id,
              { ...target, pick: plan.pick },
              lifetime,
            )
          : await api.unbindPluginReadTool(
              id,
              { ...target, linkId: plan.linkId },
              lifetime,
            );
      } catch (error) {
        // No write retries, even if the server returned no usable response.
        if (error instanceof ApiError && error.kind === "http") {
          if (error.status === 409)
            rejection = "绑定已变化，请核对最新来源后重新选择。";
          if (error.status === 403)
            rejection = "本次更改未获允许，请检查个人工具权限。";
        }
      } finally {
        writing.delete(id);
        if (attempted) notify();
      }
      if (lifetime.aborted || catalog() !== snapshot) stale();
      const view = await open(at, owner);
      const after = view.options.links.find((l) => l.ref === ref);
      const cleared = plan.affected.every(
        (old) =>
          !view.options.links.some(
            (link) =>
              link.linkId === old.linkId ||
              (link.ref === old.ref && old.ref !== ref),
          ),
      );
      const confirmed =
        cleared &&
        (result === null
          ? !after
          : result &&
            after &&
            result.linkId === after.linkId &&
            result.ref === after.ref &&
            result.toolId === after.toolId &&
            result.revision === after.revision &&
            JSON.stringify(pluginToolTarget(options, result.toolId)) ===
              JSON.stringify(pluginToolTarget(view.options, after.toolId)));
      return {
        view,
        notice:
          rejection ??
          (confirmed
            ? plan.pick
              ? "已绑定所选工具。"
              : "已解除该工具的绑定。"
            : "未能确认本次更改。已重新查询，请核对下方的当前绑定。"),
      };
    }
    return { options, current, signal, save };
  }
  const sources: LoadPluginToolSources = async (at, signal) => {
    const { options, signal: life, current } = await open(at, signal);
    if (!current()) stale();
    return Object.freeze({
      at: options.at,
      sidebarView: options.sidebarView,
      signal: life,
      current,
      tools: freezePluginSnapshot(
        options.links.map((link) => ({
          link,
          ...pluginToolTarget(options, link.toolId),
        })),
      ),
    });
  };
  return { open, sources, invalidate };
}
