import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useWorkspaceApi } from "../api";
import type { PluginHost } from "../_lib/plugin-host";
import { usePluginTaskPanel } from "./use-workspace-plugin-panel";
import { useWorkspacePlugins } from "./use-workspace-plugins";
import type { useWorkspace, WorkspaceView } from "./use-workspace";
import type { PluginManagement } from "../_components/plugins/plugin-management";
import { getConversation } from "../chat/_lib/chat-api";

export function usePluginNavigation(
  workspace: ReturnType<typeof useWorkspace>,
  host: PluginHost | undefined,
) {
  const { api } = useWorkspaceApi();
  const { chat, selectView } = workspace;
  const [full, setFull] = useState(false);
  const [visit, setVisit] = useState(0);
  const [overlay, setOverlay] = useState(false);
  const [leave, setLeave] = useState<{
    signal: AbortSignal;
    action(): void;
    resume(): void;
  }>();
  const pending = useRef<typeof leave>(undefined);
  const resume = useRef<(() => void) | undefined>(undefined);
  const returnAction = useRef<() => void>(undefined);
  const onReturn = useCallback(() => returnAction.current?.(), []);
  const chatId = useRef<string | null>(null);
  const currentChat = useCallback(
    (id: string) => !!id && chatId.current === id,
    [],
  );
  const plugins = useWorkspacePlugins(host, onReturn, currentChat);
  const active = plugins?.active;
  useLayoutEffect(() => {
    chatId.current =
      !active && workspace.view === "chat" ? chat.conversationId : null;
    return () => {
      chatId.current = null;
    };
  }, [active, workspace.view, chat.conversationId]);
  const tasks = usePluginTaskPanel(workspace, plugins);
  const [origin, setOrigin] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const lastFocus = useRef<HTMLElement | null>(null);
  const returning = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (!active && lastFocus.current) {
      const trigger = lastFocus.current;
      lastFocus.current = null;
      trigger.focus({ preventScroll: true });
      if (document.activeElement !== trigger) {
        document
          .querySelector<HTMLElement>(
            'nav[aria-label="工作区"] [aria-current="page"]',
          )
          ?.focus();
      }
    }
  }, [active, workspace.view, visit]);

  if (active && !origin && chat.sending && chat.conversationId)
    setOrigin(chat.conversationId);

  if (
    leave &&
    (leave.signal.aborted || leave.signal !== plugins?.signal || !active)
  )
    setLeave(undefined);

  // Restore focus after the modal and viewport attributes have committed.
  useLayoutEffect(() => {
    if (leave) return;
    pending.current = undefined;
    const restore = resume.current;
    resume.current = undefined;
    restore?.();
  }, [leave]);

  function guard(action: () => void) {
    if (pending.current || returning.current) return;
    if (
      plugins &&
      active &&
      ["displayed", "loading", "timeout"].includes(active.status)
    ) {
      const choice = {
        signal: plugins.signal,
        action,
        resume: plugins.view.prepareLeave(),
      };
      pending.current = choice;
      setLeave(choice);
    } else action();
  }
  function decide(confirmed: boolean) {
    if (!leave || leave !== pending.current || leave.signal.aborted) return;
    pending.current = undefined;
    // A refused navigation can also leave the original viewport in place.
    // Its cover must end with this dialog, even if no destination opened.
    resume.current = leave.resume;
    setLeave(undefined);
    if (confirmed) leave.action();
  }
  function finish(next: WorkspaceView) {
    tasks.close();
    if (active) {
      lastFocus.current = active.trigger;
      plugins?.view.close();
    }
    setFull(false);
    selectView(next);
  }
  function back() {
    if (!plugins || !active) return;
    const { signal } = plugins;
    const id = chat.conversationId;
    guard(async () => {
      // Accept first-turn URL promotion, never silently return to another thread.
      let allowed = !!id && id === origin;
      if (id && allowed) {
        const controller = new AbortController();
        returning.current = controller;
        setChecking(true);
        plugins.view.invalidate();
        try {
          const thread = await getConversation(
            api,
            id,
            AbortSignal.any([
              signal,
              controller.signal,
              AbortSignal.timeout(5000),
            ]),
          );
          allowed = thread.id === id;
        } catch {
          allowed = false;
        }
        returning.current = null;
        if (signal.aborted) return;
        setChecking(false);
        if (controller.signal.aborted) allowed = false;
      }
      if (!allowed) setVisit((value) => value + 1);
      finish(allowed ? "chat" : "skills");
    });
  }
  useLayoutEffect(() => {
    returnAction.current = () => {
      if (overlay || leave || plugins?.approval) return;
      if (tasks.visible) return tasks.close();
      if (full) setFull(false);
      else back();
    };
  });
  useLayoutEffect(
    () => () => {
      returning.current?.abort();
    },
    [chat.conversationId],
  );
  useLayoutEffect(() => {
    if (!active || tasks.visible || plugins?.approval) return;
    function key(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || overlay || leave)
        return;
      event.preventDefault();
      if (full) setFull(false);
      else onReturn();
    }
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [
    active,
    full,
    overlay,
    leave,
    onReturn,
    tasks.visible,
    plugins?.approval,
  ]);

  // Keep a streaming answer from rerendering the hidden extension directory.
  const openAction = useRef<PluginManagement["open"]>(undefined);
  useLayoutEffect(() => {
    openAction.current =
      plugins &&
      ((ref, trigger, viewId) => {
        if (tasks.visible) tasks.close();
        if (
          active &&
          active.item.installationId === ref.installationId &&
          active.item.version === ref.expectedVersion &&
          active.viewId ===
            (viewId ??
              ("binding" in active.item
                ? undefined
                : active.item.sidebarView)) &&
          ("binding" in active.item
            ? !["failed", "blocked", "expired"].includes(active.status)
            : ["displayed", "loading"].includes(active.status))
        ) {
          if (active.status === "displayed")
            requestAnimationFrame(() => plugins.view.focus());
          else
            document
              .querySelector<HTMLElement>("[data-plugin-toolbar] button")
              ?.focus();
          return;
        }
        guard(() => {
          if (!active) setOrigin(chat.conversationId);
          plugins.management.open(ref, trigger, viewId);
        });
      });
  });
  const actions = plugins?.management;
  const management = useMemo<PluginManagement | undefined>(
    () =>
      actions && {
        ...actions,
        open(ref, trigger, viewId) {
          openAction.current?.(ref, trigger, viewId);
        },
      },
    [actions],
  );
  return {
    tasks,
    approval: plugins?.approval,
    management,
    active,
    view: plugins?.view,
    visit,
    full: !!active && full,
    toggle: () => setFull((value) => !value),
    overlay,
    onOverlay: setOverlay,
    back,
    checking,
    hasChat: !!chat.conversationId && chat.conversationId === origin,
    leave: leave?.action,
    confirm: () => decide(true),
    cancel: () => decide(false),
    select(next: WorkspaceView) {
      if (tasks.visible) tasks.close();
      if (active && next === "chat" && chat.conversationId) back();
      else guard(() => finish(next));
    },
    retry() {
      guard(() => plugins?.view.retry());
    },
    logout() {
      guard(() => {
        finish("chat");
        workspace.onLogout();
      });
    },
  };
}
