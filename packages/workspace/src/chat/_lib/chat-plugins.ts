import {
  mcpSelectionSchema,
  pluginSelectionSchema,
  type PluginReadAt,
} from "@best/contracts";
import type { PluginManagement } from "../../_components/plugins/plugin-management";
import type { BoundPluginTool } from "../../_hooks/use-workspace-plugin-bindings";
import type { ChatTool } from "./chat-mcp";
import type { ChatViewProps } from "./chat-view";

export type ChatPlugin = Readonly<{
  at: PluginReadAt;
  name: string;
  version: string;
  open(signal: AbortSignal): Promise<ChatPluginOptions>;
}>;
export type ChatPluginOptions = Readonly<{
  plugin: ChatPlugin;
  tools: readonly BoundPluginTool[];
  signal: AbortSignal;
  current(): boolean;
}>;
export type ChatPluginChoice = Readonly<{
  options: ChatPluginOptions;
  selected: readonly BoundPluginTool[];
}>;

type Tools = ChatViewProps["tools"];

function unavailable(): never {
  throw new Error("工具来源已变化，请重新选择。");
}

// Keep the originating picker and its real loader private. A copied option,
// catalog row or history message is never a substitute for a live binding.
const owner = Symbol("chat tool picker");
type IssuedOptions = ChatPluginOptions & {
  [owner]?: NonNullable<Tools>["api"];
};
function issuedBy(options: IssuedOptions) {
  return options[owner];
}

export function chatPluginTools(
  tools: Tools,
  management?:
    | (Pick<PluginManagement, "catalogV2" | "busy"> & {
        readTools?: Pick<NonNullable<PluginManagement["readTools"]>, "sources">;
      })
    | null,
): Tools {
  const load = management?.readTools?.sources;
  const catalog = management?.catalogV2;
  if (
    !tools ||
    !load ||
    !catalog ||
    tools.api.signal.aborted ||
    catalog.userId !== tools.userId ||
    management?.busy
  )
    return tools;
  const plugins: ChatPlugin[] = [];
  for (const item of catalog.list) {
    if (
      !("source" in item) ||
      !item.enabled ||
      item.removing ||
      !item.readDeclaration
    )
      continue;
    const refs = new Set(item.readDeclaration.chatTools);
    const at = Object.freeze({
      installationId: item.installationId,
      expectedVersion: item.version,
      expectedRevisionId: item.revisionId,
    });
    const plugin: ChatPlugin = {
      at,
      name: item.name,
      version: item.packageVersion,
      async open(cancel) {
        const request = AbortSignal.any([tools.api.signal, cancel]);
        request.throwIfAborted();
        const result = await load(at, request).catch(unavailable);
        const signal = AbortSignal.any([request, result.signal]);
        const current = () => !signal.aborted && result.current();
        if (
          !current() ||
          result.at.installationId !== at.installationId ||
          result.at.expectedRevisionId !== at.expectedRevisionId ||
          result.at.expectedVersion !== at.expectedVersion
        )
          return unavailable();
        const options = {
          plugin,
          signal,
          current,
          tools: Object.freeze(
            result.tools.filter(({ link }) => refs.has(link.ref)),
          ),
        };
        Object.defineProperty(options, owner, { value: tools.api });
        return Object.freeze(options);
      },
    };
    plugins.push(Object.freeze(plugin));
  }
  return { ...tools, plugins };
}

export function pluginSelection({ options, selected }: ChatPluginChoice) {
  return { ...options.plugin.at, tools: selected.map((tool) => tool.link) };
}

export function validToolChoice(
  personal: readonly ChatTool[],
  plugin?: ChatPluginChoice,
) {
  if (
    plugin &&
    (!issuedBy(plugin.options) ||
      !plugin.options.current() ||
      !plugin.selected.every((tool) => plugin.options.tools.includes(tool)) ||
      !pluginSelectionSchema.safeParse(pluginSelection(plugin)).success)
  )
    return false;
  const toolIds = [
    ...personal.map((t) => t.id),
    ...(plugin?.selected.map((t) => t.link.toolId) ?? []),
  ];
  return !toolIds.length || mcpSelectionSchema.safeParse({ toolIds }).success;
}

function sameSource(a: BoundPluginTool, b: BoundPluginTool) {
  return (
    a.link.linkId === b.link.linkId &&
    a.link.ref === b.link.ref &&
    a.link.revision === b.link.revision &&
    a.link.toolId === b.link.toolId &&
    a.connectionId === b.connectionId &&
    a.serviceId === b.serviceId &&
    a.name === b.name &&
    a.service === b.service &&
    a.origin === b.origin &&
    a.hasCredential === b.hasCredential
  );
}

export async function checkPluginChoice(
  api: NonNullable<Tools>["api"],
  choice: ChatPluginChoice,
  signal: AbortSignal,
): Promise<ChatPluginChoice> {
  if (issuedBy(choice.options) !== api || !validToolChoice([], choice))
    return unavailable();
  const options = await choice.options.plugin.open(signal);
  if (!choice.options.current() || !options.current()) return unavailable();
  const selected = choice.selected.map(
    (original) =>
      options.tools.find((t) => sameSource(t, original)) ?? unavailable(),
  );
  return { options, selected };
}
