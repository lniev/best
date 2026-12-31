import type {
  BranchCommand,
  GitCommand,
  LocalAgentBridge,
  LocalCommand,
  LocalSnapshot,
  LocalStreamUpdate,
  LocalStreamBatch,
} from "@best/desktop-sdk";
import { codexThreadBlockedMessages } from "@best/contracts";
import type { useSession } from "@best/workspace/session";
import { HISTORY_BUSY_MESSAGE, LOCAL_PROFILE_ID } from "../../../shared/local-profile";
import { historyBusy, historyRetryDelay } from "./history-retry";
import { createSidebarSource } from "./sidebar-source";
import { applyStreamBatch } from "./stream-updates";
import { refreshingLabels, type ModelLabels } from "./model-labels";

export type Action = Exclude<LocalCommand, { op: "snapshot" }> | BranchCommand;
export type OnThreadBlocked = (state: keyof typeof codexThreadBlockedMessages) => void;
type Session = ReturnType<typeof useSession>["session"];

// The device profile belongs only to the signed-out local panel. An auth
// transition must also invalidate an IPC response already in flight.
export function currentAgentSession(
  userId: number,
  localProfile: boolean,
  expected: Session,
  current: Session | undefined,
) {
  if (expected !== current) return false;
  if (localProfile) {
    return userId === LOCAL_PROFILE_ID &&
      (expected.status === "anonymous" || expected.status === "error");
  }
  return userId !== LOCAL_PROFILE_ID && expected.user?.id === userId;
}

type ModelCommand = Extract<Action, { op: "models" }>;
type ModelRead = {
  automatic: boolean;
  result: Promise<LocalSnapshot | undefined>;
};

type State = {
  snapshot?: LocalSnapshot;
  labels?: ModelLabels;
  pending?: Action["op"] | "git";
  modelReads?: ReadonlyMap<string, ModelRead>;
  error?: string;
};

// Main sends short, user-facing AgentError messages. Keep Electron's
// transport errors (which may include paths and channel names) out of the UI.
function message(error: unknown, fallback: string) {
  const text =
    error instanceof Error ? error.message.replace(/^Error: /, "") : "";
  return /^[\p{Script=Han}]/u.test(text) &&
    text.length <= 256 &&
    !/[\p{Cc}\p{Cf}\\/]/u.test(text)
    ? text
    : fallback;
}

// Keep a single read in flight. A notification during a read must cause a
// second read, even when the first read happened to return a recent revision.
export function createAgentClient(
  bridge: LocalAgentBridge,
  userId: number,
  current: () => boolean,
) {
  const sidebar = createSidebarSource();
  let state: State = {};
  let listener: (() => void) | undefined;
  let generation = 0;
  let reading = false;
  let dirty = false;
  let forced = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  const live = (epoch: number) =>
    epoch === generation && !!listener && current();
  function publish(next: State) {
    state = next;
    listener?.();
  }

  function accept(next: LocalSnapshot, batch?: LocalStreamBatch) {
    if (next.userId !== userId) {
      sidebar.clear();
      publish({ error: "登录状态已变化，请重新打开本机任务。" });
      return;
    }
    if (!state.snapshot || next.revision > state.snapshot.revision) {
      sidebar.update(next, batch);
      const labels = refreshingLabels(state.snapshot, next, state.labels);
      publish({ ...(state.snapshot && state), snapshot: next, labels });
    }
    return state.snapshot;
  }

  async function refresh(incremental = false) {
    const epoch = generation;
    if (!live(epoch)) return;
    clearTimeout(retry);
    dirty = true;
    // A forced read (first screen, manual reload) must not be degraded to an
    // incremental batch by a notification arriving while a read is running.
    if (!incremental) forced = true;
    if (reading || state.pending) return;
    reading = true;
    while (dirty && live(epoch)) {
      dirty = false;
      const base = forced ? undefined : state.snapshot;
      forced = false;
      try {
        const next = base
          ? await readUpdate(base, epoch)
          : {
              snapshot: await bridge.request({ op: "snapshot" }),
              batch: undefined,
            };
        // A newer snapshot that arrived while the read was in flight (a
        // command result) is kept; a batch built on a stale base is dropped
        // and the held snapshot is read again from its own base.
        if (live(epoch)) {
          if (next) {
            attempts = 0;
            accept(next.snapshot, next.batch);
          } else if (base && state.snapshot !== base) dirty = true;
        }
      } catch (error) {
        if (!live(epoch)) return;
        if (!state.snapshot && historyBusy(error)) {
          dirty = false;
          publish({ error: HISTORY_BUSY_MESSAGE });
          retry = setTimeout(() => {
            if (live(epoch)) void refresh();
          }, historyRetryDelay(attempts++));
        } else publish({ error: message(error, "暂时无法读取本机任务，请重新加载。") });
      }
    }
    if (live(epoch)) reading = false;
  }

  // Reads the next batch from the held snapshot, or falls back to a full
  // snapshot on a missing frame or any mismatch so partial data is never shown.
  // Returns undefined when the read ended without result because the base is
  // no longer held; accept ignores any snapshot not newer than the held one.
  async function readUpdate(base: LocalSnapshot, epoch: number) {
    const update = bridge.updates;
    if (update) {
      let result: LocalStreamUpdate;
      try {
        result = await update({
          userId: base.userId,
          revision: base.revision,
        });
      } catch (error) {
        if (live(epoch) && state.snapshot !== base) return undefined;
        throw error;
      }
      if (!live(epoch)) return undefined;
      // A newer snapshot was published during the read: keep it, and leave
      // the pending notification to read incrementally from that snapshot.
      if (state.snapshot !== base) return undefined;
      if ("snapshot" in result)
        return { snapshot: result.snapshot, batch: undefined };
      const next = applyStreamBatch(base, result.batch);
      if (next) return { snapshot: next, batch: result.batch };
    }
    const next = await bridge.request({ op: "snapshot" });
    if (!live(epoch)) return undefined;
    // A full snapshot still answers a base that is no longer held; accept
    // keeps any newer data already published.
    return { snapshot: next, batch: undefined };
  }

  async function run<T extends { snapshot: LocalSnapshot }>(
    op: NonNullable<State["pending"]>,
    invoke: () => Promise<T>,
    propagate: boolean,
    onThreadBlocked?: OnThreadBlocked,
  ) {
    if (!live(generation) || state.pending || !state.snapshot) return;
    // Invalidate an older read before issuing an action. A late rejection
    // must not displace the action result or clear a new approval.
    const epoch = ++generation;
    reading = false;
    publish({ ...state, pending: op, error: undefined });
    try {
      const next = await invoke();
      if (live(epoch) && accept(next.snapshot)) return next;
    } catch (error) {
      if (live(epoch)) {
        if (propagate) {
          dirty = true;
          throw error;
        }
        const reason = message(error, "操作未完成，请核对任务状态。");
        // Only exact preflight refusals are safe to replace with a live
        // per-conversation status. Other failures may have reached the agent.
        if (onThreadBlocked && reason === codexThreadBlockedMessages.busy) onThreadBlocked("busy");
        else if (onThreadBlocked && reason === codexThreadBlockedMessages.closing) onThreadBlocked("closing");
        else publish({ ...state, error: reason });
        dirty = true;
      }
    } finally {
      if (live(epoch)) {
        publish({ ...state, pending: undefined });
        if (dirty) void refresh();
      }
    }
  }

  // Presets can read their catalog independently of a foreground command.
  // Each published map belongs to one subscription, including across logout.
  function readModels(command: ModelCommand) {
    const { agentId, automatic, forModel } = command;
    const key = automatic && forModel ? agentId + "/" + forModel : agentId;
    const pending = state.modelReads?.get(key);
    if (pending) return pending.result;
    if (!live(generation) || !state.snapshot || state.pending) return;
    const epoch = generation;
    const owns = () => state.modelReads?.get(key) === request;
    async function read() {
      try {
        if (!owns() || !live(epoch)) return;
        const next = await bridge.request(command);
        if (!owns()) return;
        if (live(epoch)) return accept(next);
        // A foreground action invalidated the old snapshot. Reconcile through
        // the normal read path, without overwriting that action or its error.
        if (
          live(generation) &&
          next.userId === userId &&
          state.snapshot &&
          next.revision > state.snapshot.revision
        )
          void refresh();
      } catch (error) {
        if (automatic || !owns() || !live(epoch)) return;
        publish({
          ...state,
          error: message(error, "读取模型失败，请刷新重试。"),
        });
      } finally {
        if (owns()) {
          const modelReads = new Map(state.modelReads);
          modelReads.delete(key);
          publish({ ...state, modelReads });
        }
      }
    }
    const request: ModelRead = {
      automatic: !!automatic,
      result: Promise.resolve().then(read),
    };
    publish({
      ...state,
      modelReads: new Map(state.modelReads).set(key, request),
      error: automatic ? state.error : undefined,
    });
    return request.result;
  }

  async function send(command: Action, onThreadBlocked?: OnThreadBlocked) {
    if (command.op === "refreshKimiUsage") {
      // An optional meter read must not block the composer or dismiss the popup.
      const epoch = generation;
      if (!live(epoch) || state.pending) return;
      const next = await bridge.request(command).catch(() => undefined);
      if (next && live(epoch)) return accept(next);
      return;
    }
    if (command.op === "decide" || command.op === "answerQuestions") {
      const request = state.snapshot?.approval;
      if (!request || command.approvalId !== request.id ||
          (command.op === "answerQuestions") !== !!request.questions ||
          (command.op === "decide" && command.choice === "session" && !request.remember))
        return;
    }
    if (command.op === "models") {
      const preset = state.snapshot?.agents.find(
        (agent) => agent.id === command.agentId,
      )?.autoListModels;
      if (preset) return readModels(command);
      if (command.automatic) return;
    }
    const result = await run(
      command.op,
      async () => ({
        snapshot: await ("branch" in command
          ? bridge.changeBranch(command)
          : bridge.request(command)),
      }),
      "branch" in command,
      command.op === "start" && command.agentId === "codex" && command.conversationId && !command.queue
        ? onThreadBlocked : undefined,
    );
    return result?.snapshot;
  }

  return {
    sidebar,
    snapshot: () => state,
    send,
    git(command: GitCommand) {
      return run("git", () => bridge.git(command), true);
    },
    reload() {
      publish({ ...state, error: undefined });
      void refresh();
    },
    subscribe(notify: () => void) {
      listener = notify;
      const unsubscribe = bridge.onChange(() => void refresh(true));
      void refresh();
      return () => {
        ++generation;
        clearTimeout(retry);
        attempts = 0;
        listener = undefined;
        sidebar.clear();
        state = {};
        dirty = reading = false;
        forced = false;
        unsubscribe();
      };
    },
  };
}
