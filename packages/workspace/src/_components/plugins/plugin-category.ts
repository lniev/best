import type { PluginRevisionSummary } from "@best/contracts";

export type SectionKey = "plugins" | "apps";

type Item =
  | Pick<PluginRevisionSummary, "kind" | "openViews" | "sidebarView" | "sdk">
  | { binding: unknown };

type Declaration = { chatTools: readonly string[] };

export function purposes(
  item: Item,
  declaration?: Declaration,
): { apps: boolean; plugins: boolean } {
  if ("binding" in item) return { apps: true, plugins: false };
  // Hybrid falls back to the plugin section when no declaration is available.
  const plugins =
    item.kind === "chat" ||
    (item.kind === "hybrid" && !declaration) ||
    !!item.sdk?.chatPanels.length ||
    !!item.sdk?.taskCards.length ||
    !!declaration?.chatTools.length;
  const apps =
    item.kind === "app" ||
    item.kind === "legacy" ||
    !!item.sidebarView ||
    !!item.openViews.length ||
    !plugins;
  return { apps, plugins };
}

export function splitDirectory<T extends Item>(
  items: readonly T[],
  read: (item: T) => Declaration | undefined,
): { plugins: T[]; apps: T[] } {
  const plugins: T[] = [];
  const apps: T[] = [];
  for (const item of items) {
    const flags = purposes(item, read(item));
    if (flags.plugins) plugins.push(item);
    if (flags.apps) apps.push(item);
  }
  return { plugins, apps };
}

export function destination(
  item: PluginRevisionSummary,
  source: SectionKey,
): SectionKey {
  const flags = purposes(item, item.readDeclaration);
  return flags[source] ? source : source === "plugins" ? "apps" : "plugins";
}
