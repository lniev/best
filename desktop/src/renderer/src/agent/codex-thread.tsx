import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { CodexThreadQuery, CodexThreadState } from "@best/contracts";
import type { LocalAgentBridge, LocalSnapshot } from "@best/desktop-sdk";
import { ManagementNotice } from "@best/workspace/management";
import type { Action, OnThreadBlocked } from "./client";
import type { resolveSelection } from "./selection";

const messages = {
  busy: "会话正在其他客户端使用",
  closing: "会话正在关闭",
};
type Occupied = keyof typeof messages;
type Selection = Pick<ReturnType<typeof resolveSelection>, "agent" | "project" | "agentTurns" | "running">;

export function codexThreadQuery(
  { agent, project, agentTurns, running }: Selection,
  active: boolean,
): CodexThreadQuery | undefined {
  // An empty branch and relocated history don't have a native thread here.
  // During our own turn the composer must still allow stop, steer and queue.
  if (!active || running || !project?.authorized || agent?.id !== "codex" ||
      !agent.available || !agent.resume || agent.enabled === false) return;
  const turn = agentTurns.find((task) => task.agentId === "codex" && task.projectId === project.id &&
    !task.compact && !task.relocated && task.status !== "scheduled" && task.status !== "queued");
  if (turn) return { projectId: project.id, conversationId: turn.conversationId };
}

export function pollCodexThread(
  read: () => Promise<CodexThreadState>,
  visible: () => boolean,
  publish: (state: CodexThreadState) => void,
) {
  let disposed = false;
  let reading = false;
  let requested = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function refresh() {
    clearTimeout(timer);
    if (disposed || !visible()) return;
    if (reading) {
      requested = true;
      return;
    }
    reading = true;
    let state: CodexThreadState;
    try {
      state = await read();
    } catch {
      state = "unknown";
    }
    reading = false;
    if (disposed) return;
    // A failed send or a new focus can invalidate a sample already in flight.
    if (requested) {
      requested = false;
      void refresh();
      return;
    }
    if (!visible()) return;
    publish(state);
    timer = setTimeout(refresh, state === "busy" || state === "closing" ? 2000 : 5000);
  }
  return {
    refresh,
    stop() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}

export function useCodexThread(
  bridge: Pick<LocalAgentBridge, "codexThreadState"> | undefined,
  userId: number,
  selection: Selection,
  active: boolean,
  field: RefObject<HTMLTextAreaElement | null>,
  send: (action: Action, onThreadBlocked?: OnThreadBlocked) => Promise<LocalSnapshot | undefined>,
) {
  const { projectId, conversationId } = codexThreadQuery(selection, active) ?? {};
  const read = bridge?.codexThreadState;
  const owner = useMemo(() => read && projectId && conversationId
    ? { userId, projectId, conversationId, read } : undefined,
  [userId, projectId, conversationId, read]);
  const [sample, setSample] = useState<{ owner: typeof owner; state: CodexThreadState }>();
  const current = useRef<{ owner: typeof owner; refresh(): void } | undefined>(undefined);
  useEffect(() => {
    const input = field.current;
    if (!owner || !input) return;
    let inView = input.checkVisibility({ checkVisibilityCSS: true });
    const visible = () => inView && !document.hidden && input.isConnected &&
      input.checkVisibility({ checkVisibilityCSS: true });
    const watcher = pollCodexThread(
      () => owner.read({ projectId: owner.projectId, conversationId: owner.conversationId }),
      visible,
      (state) => setSample((previous) =>
        previous?.owner === owner && previous.state === state ? previous : { owner, state }),
    );
    const { refresh } = watcher;
    current.current = { owner, refresh };
    // The main composer can be hidden by a maximized tool without unmounting.
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry || entry.isIntersecting === inView) return;
      inView = entry.isIntersecting;
      void refresh();
    });
    observer.observe(input);
    input.addEventListener("focus", refresh);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    void refresh();
    return () => {
      watcher.stop();
      current.current = undefined;
      observer.disconnect();
      input.removeEventListener("focus", refresh);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [owner, field]);

  const state = owner && sample?.owner === owner ? sample.state : undefined;
  const occupied = state === "busy" || state === "closing" ? state : undefined;
  async function sendTurn(action: Action, onThreadBlocked?: OnThreadBlocked) {
    if (!owner || action.op !== "start" || action.agentId !== "codex" ||
        action.conversationId !== owner.conversationId || action.projectId !== owner.projectId)
      return send(action);
    if (occupied) return;
    const result = await send(action, (state) => {
      onThreadBlocked?.(state);
      if (current.current?.owner === owner) setSample({ owner, state });
    }).catch(() => undefined);
    if (!result?.tasks.some((task) => task.id === action.taskId) && current.current?.owner === owner)
      current.current.refresh();
    return result;
  }
  return { occupied, reason: occupied ? messages[occupied] : undefined, sendTurn };
}

export function CodexThreadNotice({ state }: { state: Occupied }) {
  return (
    <ManagementNotice tone="warning" role="status" data-codex-thread-state={state}>
      {messages[state]}
    </ManagementNotice>
  );
}
