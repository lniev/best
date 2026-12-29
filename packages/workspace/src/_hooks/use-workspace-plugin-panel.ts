import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  ChatPluginTasks,
  PluginTaskAnchor,
  WorkspaceTaskPanelProps,
} from "../_lib/plugin-host";
import type { PluginTaskRow } from "../plugin-task-host";
import type { useWorkspace } from "./use-workspace";
import type { useWorkspacePlugins } from "./use-workspace-plugins";
import { chatEntries, taskAnchor } from "./use-workspace-plugin-tasks";

type ChatSource = Pick<
  ReturnType<typeof useWorkspace>["chat"],
  "conversationId" | "messages" | "pluginHistory"
> & { chatVisible: boolean };
function hasAnchor(source: ChatSource, anchor: PluginTaskAnchor) {
  return (
    source.chatVisible &&
    source.conversationId === anchor.conversationId &&
    source.messages.some(
      (m) =>
        m.id === anchor.messageId &&
        m.role === "user" &&
        m.conversationId === anchor.conversationId &&
        m.status === "completed" &&
        !m.redacted &&
        source.pluginHistory?.has(m),
    )
  );
}
const empty: readonly PluginTaskRow[] = [];
const serverRows = () => empty;

export function usePluginTaskPanel(
  workspace: ReturnType<typeof useWorkspace>,
  plugins: ReturnType<typeof useWorkspacePlugins>,
) {
  const { chat, view } = workspace;
  const { conversationId, messages, pluginHistory } = chat;
  const tasks = plugins?.ready ? plugins.tasks : undefined;
  const { page, panel, signal } = plugins ?? {};
  const [list, setList] = useState<HTMLElement>();
  if (list && !tasks) setList(undefined);
  const data = plugins?.management.data;
  const focus = useRef<HTMLElement | null>(null);
  const chatVisible = view === "chat" && !plugins?.active;
  const source = useRef({
    chatVisible,
    conversationId,
    messages,
    pluginHistory,
  });
  const listen = useCallback(
    (notify: () => void) => tasks?.watch(notify) ?? (() => {}),
    [tasks],
  );
  const read = useCallback(() => tasks?.list() ?? empty, [tasks]);
  const rows = useSyncExternalStore(listen, read, serverRows);
  const intent = page?.intent;
  const taskId = intent && "taskId" in intent ? intent.taskId : undefined;
  const visible = !!(tasks && (page || list));
  const names = useMemo(
    () => new Map(data?.list.map((item) => [item.installationId, item.name])),
    [data],
  );
  const close = useCallback(() => {
    panel?.close();
    setList(undefined);
  }, [panel]);
  useLayoutEffect(() => {
    source.current = { chatVisible, conversationId, messages, pluginHistory };
    if (
      !tasks ||
      (intent &&
        "anchor" in intent &&
        !hasAnchor(source.current, intent.anchor))
    ) {
      if (page) panel?.close();
    } else if (
      taskId &&
      !rows.some((row) => row.taskId === taskId && row.canOpen)
    ) {
      panel?.close();
    }
  }, [
    chatVisible,
    conversationId,
    messages,
    pluginHistory,
    intent,
    tasks,
    taskId,
    rows,
    panel,
    page,
  ]);
  useLayoutEffect(() => {
    if (visible || !focus.current) return;
    const target = focus.current;
    focus.current = null;
    if (signal?.aborted) return;
    if (target.isConnected) target.focus({ preventScroll: true });
    if (document.activeElement !== target)
      document
        .querySelector<HTMLElement>(
          'nav[aria-label="工作区"] [aria-current="page"]',
        )
        ?.focus({ preventScroll: true });
  }, [visible, signal]);
  const chatTasks = useMemo<ChatPluginTasks | undefined>(() => {
    if (!tasks || !panel || !data || !signal || !conversationId || !chatVisible)
      return;
    function current(anchor: PluginTaskAnchor) {
      return (
        !signal?.aborted &&
        conversationId === anchor.conversationId &&
        hasAnchor(source.current, anchor)
      );
    }
    return {
      entries: chatEntries(data),
      watch: (notify) => tasks.watch(notify),
      async cards(anchor, outer) {
        const exact = taskAnchor(anchor);
        if (!current(exact) || outer.aborted) return [];
        const cards = await tasks.cards(
          exact,
          AbortSignal.any([signal, outer]),
        );
        return current(exact) && !outer.aborted ? cards : [];
      },
      open(entry, anchor, trigger) {
        if (current(anchor) && panel.openPanel(trigger, { entry, anchor })) {
          focus.current = trigger;
          setList(undefined);
        }
      },
      reopen(taskId, anchor, trigger) {
        if (current(anchor) && panel.openPanel(trigger, { taskId, anchor })) {
          focus.current = trigger;
          setList(undefined);
        }
      },
    };
  }, [tasks, panel, data, signal, conversationId, chatVisible]);
  const actions = useMemo<WorkspaceTaskPanelProps["actions"] | undefined>(
    () =>
      tasks &&
      signal && {
        command: (action, outer) =>
          tasks.command(action, AbortSignal.any([outer, signal])),
        readResult: (query, outer) =>
          tasks.readResult(query, AbortSignal.any([outer, signal])),
      },
    [tasks, signal],
  );
  function showList(trigger?: HTMLElement) {
    if (!tasks || !panel || signal?.aborted) return;
    if (trigger) focus.current = trigger;
    panel.close();
    setList(trigger ?? list ?? focus.current ?? undefined);
  }
  return {
    chatTasks,
    rows,
    names,
    visible,
    actions,
    taskId,
    page,
    panel,
    close,
    showList,
    reopen(id: string, trigger: HTMLElement) {
      if (tasks && panel?.openPanel(trigger, { taskId: id }))
        focus.current ??= trigger;
    },
  };
}
