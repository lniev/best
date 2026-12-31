import type {
  CodeGuidePosition,
  CodeGuideSummary,
} from "@best/contracts";
import type { LocalSnapshot, SidebarBrowserState, WorkbenchLayout } from "@best/desktop-sdk";
import { branchHead } from "../agent/branch-state";
import type { ReviewTarget } from "../review";
import { keyOf, tabExists, type Tab, type TerminalTab } from "./tabs";

export const toolNames = {
  home: "新标签页",
  files: "文件",
  changes: "变更",
  browser: "页面",
  side: "侧边聊天",
  guide: "代码导读",
  info: "摘要",
  progress: "执行进度",
  terminal: "终端",
  preview: "预览",
  computer: "电脑操作",
};
export type ToolKind = keyof typeof toolNames;
export type ToolTab = { id: string } & (
  | TerminalTab
  | Extract<Tab, { kind: "preview" }>
  | { kind: "side"; projectId: string; title?: string; conversationId?: string }
  | {
      kind: "guide";
      projectId: string;
      conversationId?: string;
      taskId?: string;
      guideId?: string;
      title?: string;
      position: CodeGuidePosition;
    }
  | {
      kind: "browser";
      projectId?: string;
      url?: string;
      title?: string;
      privateMode?: boolean;
      restoreId?: string;
    }
  | {
      kind: "files" | "changes" | "home" | "info" | "progress" | "computer";
      projectId?: string;
    }
);
type GuideToolTab = Extract<ToolTab, { kind: "guide" }>;
export type BrowserTab = Extract<ToolTab, { kind: "browser" }>;
export type BrowserWindowEvent = NonNullable<SidebarBrowserState["tabWindow"]>;
export type DockMenuRequest = {
  pageId: string;
  projectId: string;
  intent: NonNullable<BrowserWindowEvent["intent"]>;
  userId: number;
  chatKey: string;
};
type DetachedSlot = {
  index: number;
  left?: string;
  right?: string;
  paired?: string;
  privateMode?: boolean;
  title?: string;
};
export type ToolGroup = {
  tabs: ToolTab[];
  active: string;
  split?: string;
  open: boolean;
  ratio: number;
  // Positions exist only while Main owns a live, detached page.
  detached?: Record<string, DetachedSlot>;
};
export type ToolGroups = Record<string, ToolGroup>;
export const cloudScope = "cloud";
export const emptyGroup: ToolGroup = {
  tabs: [],
  active: "",
  open: false,
  ratio: 560,
};
export type SavedGroup = NonNullable<WorkbenchLayout["toolGroups"]>[number];

const conversationIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The first turn of a bound conversation names its side tab; the title is
// derived from the journal and never persisted in the layout.
export function sideTab(
  id: string,
  projectId: string,
  conversationId: string,
  snapshot: LocalSnapshot,
): ToolTab | undefined {
  const turns = snapshot.tasks.filter(
    (t) => t.conversationId === conversationId && t.projectId === projectId,
  );
  if (turns.some((t) => t.agentId === "best-local")) return undefined;
  const branch = snapshot.branches?.find(
    (item) => item.id === conversationId && item.projectId === projectId,
  );
  const task = turns[0] ?? (branch ? branchHead(snapshot, branch.id) : undefined);
  if (!task && !branch) return undefined;
  const title = task
    ? Array.from(
        task.prompt.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "),
      )
        .slice(0, 32)
        .join("")
    : undefined;
  return {
    id,
    kind: "side",
    projectId,
    conversationId,
    ...(title && { title }),
  };
}

export function toolTitle(tab: ToolTab) {
  if (tab.kind === "browser" && tab.privateMode) {
    const title = tab.title?.trim();
    if (!title) return "无痕浏览";
    return title === "无痕浏览" ? title : "无痕 · " + title;
  }
  if (tab.kind === "guide") return tab.title?.trim() || toolNames.guide;
  if (tab.kind === "preview") {
    const { target } = tab;
    const label = target.path.split("/").at(-1) || target.path;
    if (target.kind === "file") return label;
    if (target.kind === "folder") return label + " · 文件夹";
    if (target.kind === "change") return label + " · 本轮变更";
    return (
      label +
      " · " +
      { staged: "已暂存", unstaged: "未暂存", untracked: "未跟踪" }[
        target.stage
      ]
    );
  }
  return ("title" in tab && tab.title) || toolNames[tab.kind];
}

export function selectTool(group: ToolGroup, id: string): ToolGroup {
  if (!group.tabs.some((tab) => tab.id === id)) return group;
  return {
    ...group,
    active: id,
    open: true,
    split: group.split === id ? group.active : group.split,
  };
}

export function addTool(
  group: ToolGroup,
  tool: ToolTab,
  replace?: string,
): ToolGroup {
  const existing = group.tabs.find((t) => {
    if (t.kind !== tool.kind) return false;
    if (t.kind === "preview" && tool.kind === "preview")
      return keyOf(t) === keyOf(tool);
    if (t.kind === "guide" && tool.kind === "guide") {
      if (tool.guideId) {
        return (
          !!t.guideId &&
          t.projectId === tool.projectId &&
          t.taskId === tool.taskId &&
          t.guideId === tool.guideId
        );
      }
      // At most one unbound guide entry per conversation.
      return (
        !t.taskId &&
        !t.guideId &&
        t.projectId === tool.projectId &&
        t.conversationId === tool.conversationId
      );
    }
    if (t.kind === "side" && tool.kind === "side") {
      // Only bound conversations are reused; unbound drafts always coexist.
      return (
        !!t.conversationId &&
        !!tool.conversationId &&
        t.projectId === tool.projectId &&
        t.conversationId === tool.conversationId
      );
    }
    return !["browser", "terminal", "side", "preview", "guide"].includes(
      tool.kind,
    );
  });
  if (existing) {
    const next =
      replace && replace !== existing.id
        ? removeTools(group, [replace])
        : group;
    const selected = selectTool(next, existing.id);
    // A location is a request to move inside one document. Keep its tab,
    // editor buffer and undo stack even when the link points to a new line.
    if (tool.kind === "preview" && tool.target.kind === "file") {
      return {
        ...selected,
        tabs: selected.tabs.map((tab) =>
          tab.id === existing.id
            ? { ...tool, id: tab.id, target: { ...tool.target } }
            : tab,
        ),
      };
    }
    // Only an explicit jump (a bound guide carrying a target view, e.g. from
    // the knowledge map) moves an already-open guide. Keep every other piece
    // of its state (known/revisit progress, zoom, pan) and only merge the
    // requested view fields. Reopening without a jump leaves position alone.
    if (
      tool.kind === "guide" &&
      existing.kind === "guide" &&
      !!tool.guideId &&
      tool.position.view !== undefined
    ) {
      return {
        ...selected,
        tabs: selected.tabs.map((tab) =>
          tab.id === existing.id && tab.kind === "guide"
            ? { ...tab, position: { ...tab.position, ...tool.position } }
            : tab,
        ),
      };
    }
    return selected;
  }
  const index = group.tabs.findIndex((t) => t.id === replace);
  const tabs = group.tabs.slice();
  if (index < 0) tabs.push(tool);
  else tabs.splice(index, 1, tool);
  return {
    ...group,
    tabs,
    open: true,
    active: tool.id,
    split: group.split === replace ? undefined : group.split,
  };
}

export function removeTools(
  group: ToolGroup,
  ids: readonly string[],
): ToolGroup {
  const tabs = group.tabs.filter((t) => !ids.includes(t.id));
  if (tabs.length === group.tabs.length) return group;
  const next = group.tabs.findIndex((t) => t.id === group.active);
  let split =
    group.split && !ids.includes(group.split) ? group.split : undefined;
  const active = ids.includes(group.active)
    ? (split ?? tabs[Math.min(next, tabs.length - 1)]?.id ?? "")
    : group.active;
  if (split === active) split = undefined;
  return { ...group, tabs, active, split, open: group.open && tabs.length > 0 };
}

export function reorderTools(group: ToolGroup, from: string, to: string) {
  const start = group.tabs.findIndex((t) => t.id === from);
  const end = group.tabs.findIndex((t) => t.id === to);
  if (start < 0 || end < 0 || start === end) return group;
  const tabs = group.tabs.slice();
  tabs.splice(end, 0, ...tabs.splice(start, 1));
  return { ...group, tabs };
}

// A window transfer is neither a close nor a new navigation. The main process
// can also dock a newly opened popup, which has no previous slot in this strip.
export function browserWindowEvent(groups: ToolGroups, event: BrowserWindowEvent): ToolGroups {
  const { op, projectId: scope, pageId: id } = event;
  if (op === "dragStart" || op === "dragEnd" || op === "settings") return groups;
  const group = groups[scope] ?? emptyGroup;
  const index = group.tabs.findIndex((tab) => tab.id === id);
  const tab = group.tabs[index];
  if (tab && (tab.kind !== "browser" || (tab.projectId ?? cloudScope) !== scope)) return groups;
  const detached = { ...group.detached };
  if (op === "detached") {
    if (tab?.kind !== "browser") return groups;
    detached[id] = {
      index,
      left: group.tabs[index - 1]?.id,
      right: group.tabs[index + 1]?.id,
      paired: group.active === id ? group.split : group.split === id ? group.active : undefined,
      privateMode: tab.privateMode || event.privateMode,
      title: event.title || tab.title,
    };
    return { ...groups, [scope]: { ...removeTools(group, [id]), detached } };
  }
  const slot = detached[id];
  delete detached[id];
  const next = { ...group };
  if (Object.keys(detached).length) next.detached = detached;
  else delete next.detached;
  if (op === "closed") return slot ? { ...groups, [scope]: next } : groups;
  if (Object.entries(groups).some(([key, other]) =>
    key !== scope && (other.detached?.[id] || other.tabs.some((item) => item.id === id)),
  )) return groups;
  const tabs = group.tabs.slice();
  const existing = tab?.kind === "browser" ? tab : undefined;
  const title = event.title || slot?.title || existing?.title;
  const page: BrowserTab = {
    kind: "browser",
    id,
    restoreId: id,
    ...(scope !== cloudScope && { projectId: scope }),
    ...((event.privateMode || slot?.privateMode || existing?.privateMode) && { privateMode: true }),
    ...(title && { title }),
  };
  if (existing) {
    tabs[index] = page;
    return { ...groups, [scope]: selectTool({ ...next, tabs }, id) };
  }
  const right = tabs.findIndex((item) => item.id === slot?.right);
  const left = tabs.findIndex((item) => item.id === slot?.left);
  const at = right >= 0 ? right : left >= 0 ? left + 1 : slot?.index ?? tabs.length;
  tabs.splice(at, 0, page);
  const split = group.split ?? (slot?.paired === group.active ? slot.paired : undefined);
  return { ...groups, [scope]: { ...next, tabs, active: id, open: true, split } };
}

// The page may finish loading after a project, account or chat switch. Only
// the original active tab may consume this one-shot menu hint.
export function dockMenuIntent(
  request: DockMenuRequest,
  target: { userId: number; chatKey: string; scope: string; group: ToolGroup },
) {
  const { group, scope } = target;
  if (!group.open || group.active !== request.pageId ||
      request.userId !== target.userId || request.chatKey !== target.chatKey ||
      request.projectId !== scope) return;
  const page = group.tabs.find((item) => item.id === request.pageId);
  if (page?.kind !== "browser" || (page.projectId ?? cloudScope) !== scope) return;
  if (page.privateMode && request.intent !== "quote") return;
  return request.intent;
}

export function restoreGroups(snapshot: LocalSnapshot): ToolGroups {
  const layout = snapshot.layout;
  const groups: ToolGroups = {};
  if (!layout) return groups;
  if (layout.toolGroups) {
    const used = new Set<string>();
    const reserved = new Set(
      layout.toolGroups.flatMap((saved) =>
        saved.tools.flatMap((value) =>
          value.kind === "browser" && value.restoreId ? [value.restoreId] : [],
        ),
      ),
    );
    for (const saved of layout.toolGroups) {
      const projectId = saved.projectId ?? undefined;
      if (projectId && !snapshot.projects.some((p) => p.id === projectId))
        continue;
      const tabs: ToolTab[] = [];
      const keys = new Map<number, string>();
      saved.tools.forEach((value, index) => {
        let id: string = crypto.randomUUID();
        let restoreId: string | undefined;
        if (
          value.kind === "browser" &&
          value.restoreId &&
          !used.has(value.restoreId)
        ) {
          id = value.restoreId;
          restoreId = value.restoreId;
        } else {
          while (used.has(id) || reserved.has(id)) id = crypto.randomUUID();
        }
        used.add(id);
        if (value.kind === "preview") {
          if (!projectId) return;
          const tab: ToolTab = {
            id,
            kind: "preview",
            target: value.target,
            projectId,
          };
          if (!tabExists(tab, snapshot)) return;
          tabs.push(tab);
        } else if (value.kind === "side") {
          if (!projectId) return;
          const tab = sideTab(id, projectId, value.conversationId, snapshot);
          if (!tab) return;
          tabs.push(tab);
        } else if (value.kind === "guide") {
          if (
            !projectId ||
            !snapshot.projects.some(
              (p) => p.id === projectId && p.authorized,
            )
          )
            return;
          const task = snapshot.tasks.find(
            (t) =>
              t.projectId === projectId &&
              t.id === value.taskId &&
              t.status === "completed",
          );
          // A guide must come from its own task in the same project and still
          // carry a matching summary; otherwise the tab cannot be reopened.
          const guide = task?.guideSummaries?.find(
            (item) => item.id === value.guideId,
          );
          if (!task || !guide) return;
          tabs.push({
            id,
            kind: "guide",
            projectId,
            conversationId: task.conversationId,
            taskId: task.id,
            guideId: guide.id,
            title: guide.title || toolNames.guide,
            position: { ...value.position },
          });
        } else {
          if (
            !projectId &&
            (value.kind === "files" || value.kind === "changes")
          )
            return;
          tabs.push(
            value.kind === "browser"
              ? {
                  id,
                  kind: "browser",
                  projectId,
                  ...(restoreId ? { restoreId } : {}),
                }
              : { id, kind: value.kind, projectId },
          );
        }
        keys.set(index, id);
      });
      const active = keys.get(saved.active) ?? tabs.at(-1)?.id ?? "";
      const split =
        saved.split !== undefined ? keys.get(saved.split) : undefined;
      groups[projectId ?? cloudScope] = {
        open: saved.open && !!active,
        tabs,
        active,
        ratio: saved.ratio,
        split: split !== active ? split : undefined,
      };
    }
    return groups;
  }
  // Legacy layouts mixed conversations and previews. Migrate just the tools.
  for (const item of layout.tabs) {
    if (item.kind !== "preview" || !tabExists(item, snapshot)) continue;
    const id = item.projectId;
    groups[id] = addTool(groups[id] ?? emptyGroup, {
      ...item,
      id: crypto.randomUUID(),
    });
  }
  for (const group of Object.values(groups)) group.open = false;
  if (layout.side !== "hidden") {
    const projectId = snapshot.activeProjectId;
    const scope = projectId ?? cloudScope;
    if (projectId || !["files", "changes"].includes(layout.side))
      groups[scope] = addTool(groups[scope] ?? emptyGroup, {
        kind: layout.side,
        projectId,
        id: crypto.randomUUID(),
      });
  }
  return groups;
}

// The active project gets first choice of the 40 safe, durable references.
export function saveGroups(
  groups: ToolGroups,
  scope: string,
  height: number,
): WorkbenchLayout {
  const toolGroups: SavedGroup[] = [];
  let left = 40;
  const ordered = Object.keys(groups).sort(
    (a, b) => Number(b === scope) - Number(a === scope),
  );
  for (const id of ordered) {
    const group = groups[id];
    const entries: { tab: ToolTab; tool: SavedGroup["tools"][number] }[] = [];
    for (const tab of group.tabs) {
      if (tab.kind === "terminal" || tab.kind === "home") continue;
      // The computer-use pane is a local session surface and stays out of the layout.
      if (tab.kind === "computer") continue;
      // Unbound side tabs (empty drafts) stay out of the durable layout.
      if (tab.kind === "side") {
        if (
          !tab.conversationId ||
          !conversationIdPattern.test(tab.conversationId)
        )
          continue;
        entries.push({
          tab,
          tool: { kind: "side", conversationId: tab.conversationId },
        });
        continue;
      }
      // Only bound guides are durable; unbound entries reopen from the task.
      if (tab.kind === "guide") {
        if (!tab.taskId || !tab.guideId) continue;
        entries.push({
          tab,
          tool: {
            kind: "guide",
            taskId: tab.taskId,
            guideId: tab.guideId,
            position: { ...tab.position },
          },
        });
        continue;
      }
      // Private pages live only in memory and never enter the durable layout.
      if (tab.kind === "browser" && tab.privateMode) continue;
      if (tab.kind === "preview")
        entries.push({
          tab,
          tool: { kind: "preview", target: tab.target },
        });
      else if (tab.kind === "browser" && conversationIdPattern.test(tab.id))
        entries.push({ tab, tool: { kind: "browser", restoreId: tab.id } });
      else if (tab.kind === "browser")
        entries.push({ tab, tool: { kind: "browser" } });
      else entries.push({ tab, tool: { kind: tab.kind } });
    }
    const retained = entries.slice(-left);
    let active = retained.findIndex((entry) => entry.tab.id === group.active);
    if (
      active < 0 &&
      group.active &&
      retained.length &&
      group.tabs.some(
        (tab) =>
          tab.id === group.active &&
          ((tab.kind === "browser" && tab.privateMode) ||
            (tab.kind === "guide" && (!tab.taskId || !tab.guideId))),
      )
    )
      active = retained.length - 1;
    const split = group.split
      ? retained.findIndex((entry) => entry.tab.id === group.split)
      : -1;
    toolGroups.push({
      projectId: id === cloudScope ? null : id,
      ratio: group.ratio,
      open: group.open && active >= 0,
      active: Math.max(0, active),
      ...(split >= 0 && split !== active && { split }),
      tools: retained.map((entry) => entry.tool),
    });
    left -= retained.length;
    if (!left) break;
  }
  return { tabs: [], side: "hidden", width: 360, height, toolGroups };
}
export function pruneGroups(groups: ToolGroups, snapshot: LocalSnapshot) {
  let result = groups;
  const archived = new Set(
    (snapshot.archivedConversations ?? []).map((entry) => entry.conversationId),
  );
  for (const [scope, group] of Object.entries(groups)) {
    const project = snapshot.projects.find((p) => p.id === scope);
    if (scope !== cloudScope && !project) {
      if (result === groups) result = { ...groups };
      delete result[scope];
      continue;
    }
    const expired = group.tabs.filter((t) =>
      t.kind === "terminal" || t.kind === "side"
        ? !project?.authorized ||
          (t.kind === "side" &&
            !!t.conversationId &&
            !snapshot.tasks.some(
              (task) =>
                task.conversationId === t.conversationId &&
                task.projectId === project?.id,
            ) &&
            !snapshot.branches?.some(
              (branch) =>
                branch.id === t.conversationId &&
                branch.projectId === project?.id,
            ))
        : t.kind === "guide"
          ? !project?.authorized ||
            (!!t.taskId &&
              !!t.guideId &&
              !snapshot.tasks.some(
                (task) =>
                  task.projectId === project?.id &&
                  task.id === t.taskId &&
                  task.status === "completed" &&
                  !!task.guideSummaries?.some(
                    (guide) => guide.id === t.guideId,
                  ),
              ))
          : t.kind === "preview" && !tabExists(t, snapshot),
    );
    const kept = expired.length
      ? removeTools(group, expired.map((t) => t.id))
      : group;
    const tabs = kept.tabs.map((tab) => {
      if (tab.kind !== "terminal" || tab.owner?.kind !== "conversation")
        return tab;
      const { id } = tab.owner;
      const exists =
        !archived.has(id) &&
        (snapshot.tasks.some(
          (task) =>
            task.conversationId === id && task.projectId === tab.projectId,
        ) ||
          !!snapshot.branches?.some(
            (branch) =>
              branch.id === id && branch.projectId === tab.projectId,
          ));
      if (exists) return tab;
      const next = { ...tab };
      delete next.owner;
      return next;
    });
    const ownerChanged = tabs.some((tab, index) => tab !== kept.tabs[index]);
    if (!expired.length && !ownerChanged) continue;
    if (result === groups) result = { ...groups };
    result[scope] = ownerChanged ? { ...kept, tabs } : kept;
  }
  return result;
}
export function previewTab(projectId: string, target: ReviewTarget): ToolTab {
  return { id: crypto.randomUUID(), kind: "preview", projectId, target };
}
export function createGuideTab(
  projectId: string,
  conversationId?: string,
  taskId?: string,
  guide?: CodeGuideSummary,
  jump?: Partial<CodeGuidePosition>,
): GuideToolTab {
  return {
    id: crypto.randomUUID(),
    kind: "guide",
    projectId,
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(guide ? { guideId: guide.id } : {}),
    title: guide?.title || toolNames.guide,
    position: { step: 0, file: 0, note: 0, mode: "diff", ...jump },
  };
}
