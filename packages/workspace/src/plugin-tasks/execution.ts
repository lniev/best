import {
  pluginTaskCancelResultSchema,
  pluginTaskResultPageSchema,
  PLUGIN_SDK_LIMITS,
  type PluginTaskCancelResult,
} from "@best/contracts";
import {
  TaskError,
  type HostDependencies,
  type TaskLease,
  type TaskRecord,
  type TaskRow,
} from "./types";
import { isTerminal, type Items, type journal, type Step } from "./journal";

export function token() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function checkedItems(items: Items, count: number) {
  if (!Array.isArray(items) || items.length !== count)
    throw new TaskError("INVALID_REQUEST");
  const copy: Items = [];
  for (let i = 0; i < count; i += PLUGIN_SDK_LIMITS.pageSize) {
    const page = pluginTaskResultPageSchema.safeParse({
      items: items.slice(i, i + PLUGIN_SDK_LIMITS.pageSize),
    });
    if (!page.success || page.data.items[0]?.index !== i + 1)
      throw new TaskError("INVALID_REQUEST");
    copy.push(...page.data.items);
  }
  return copy;
}

export type Running = ReturnType<typeof execution>;

export function execution(
  deps: HostDependencies,
  db: ReturnType<typeof journal>,
  record: TaskRecord,
  initialDeadline: number,
  check: () => void,
  changed: () => void,
  finished: () => void,
  lease?: TaskLease,
) {
  const {
    target,
    snapshot: { taskId },
  } = record;
  const control = new AbortController();
  const { signal } = control;
  let deadline = initialDeadline;
  let stop: Promise<PluginTaskCancelResult> | undefined;
  let ended = false;
  let stopped = false;
  let settling = false;
  let prompt: TaskRow["prompt"];
  let answer: ((allow: boolean) => void) | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let stopTimeout: ReturnType<typeof setTimeout> | undefined;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let resume: (() => void) | undefined;
  let paused: Promise<void> | undefined;
  let renewalVersion = 0;

  function guard() {
    if (signal.aborted || stop || ended || Date.now() >= deadline)
      throw new TaskError("STALE_CONTEXT");
    lease?.check();
    check();
  }

  function releasePrompt(allow: boolean) {
    clearTimeout(timeout);
    prompt = undefined;
    const callback = answer;
    answer = undefined;
    callback?.(allow);
  }

  function restore() {
    paused = undefined;
    resume?.();
    resume = undefined;
  }

  function teardown() {
    lease?.signal.removeEventListener("abort", interrupt);
    lease?.release();
    clearTimeout(renewal);
    clearTimeout(expiry);
    clearTimeout(stopTimeout);
    releasePrompt(false);
    restore();
    control.abort();
  }

  function finish() {
    if (ended) return;
    ended = true;
    teardown();
    finished();
  }

  async function settle(step: Step, items?: Items) {
    if (ended || settling) return;
    settling = true;
    try {
      await db.advance(
        taskId,
        step,
        items,
        step.state === "succeeded" ? guard : undefined,
        step.state === "succeeded" ? lease : undefined,
      );
    } catch {
      // A cancellation queued before the final commit owns the terminal state.
      const current = db.tasks.get(taskId)?.snapshot;
      if (current && !isTerminal(current) && !ended) {
        await db
          .advance(taskId, {
            state: stop && stopped ? "cancelled" : "interrupted",
          })
          .catch(() => {});
      }
    } finally {
      finish();
    }
  }

  function interrupt() {
    if (ended) return;
    teardown();
    void settle({ state: "interrupted" });
  }

  function schedule() {
    if (ended || signal.aborted) return;
    if (lease) {
      lease.check();
      lease.signal.addEventListener("abort", interrupt, { once: true });
      lease.activate();
      return;
    }
    const generation = ++renewalVersion;
    clearTimeout(renewal);
    const remaining = deadline - Date.now();
    if (remaining <= 0) return interrupt();
    clearTimeout(expiry);
    expiry = setTimeout(interrupt, remaining);
    renewal = setTimeout(
      async () => {
        if (ended || paused || signal.aborted) return;
        try {
          guard();
          const next = await deps.hold(target, signal);
          if (
            paused ||
            signal.aborted ||
            ended ||
            generation !== renewalVersion
          )
            return;
          guard();
          if (!Number.isSafeInteger(next) || next <= Date.now())
            throw new TaskError("STALE_CONTEXT");
          deadline = next;
          schedule();
        } catch {
          if (!signal.aborted && !paused && generation === renewalVersion)
            interrupt();
        }
      },
      Math.min(5000, Math.max(1, Math.floor(remaining / 2))),
    );
  }

  async function run(count: number) {
    if (ended) return;
    try {
      schedule();
      await db.advance(taskId, { state: "running" }, undefined, guard);
      if (paused) await paused;
      guard();
      const result = await deps.squares!(count, {
        check: lease ? guard : undefined,
        signal,
        async checkpoint(completed, total) {
          if (paused) await paused;
          guard();
          if (total !== count || prompt) throw new TaskError("INVALID_REQUEST");
          await db.advance(
            taskId,
            { state: "running", progress: { completed, total } },
            undefined,
            guard,
          );
          if (paused) await paused;
          guard();
        },
        async confirm() {
          if (paused) await paused;
          guard();
          if (prompt) throw new TaskError("CONFLICT");
          const duration = deps.promptTimeoutMs ?? 60_000;
          const decision = new Promise<boolean>((resolve) => {
            answer = resolve;
          });
          prompt = Object.freeze({
            id: token(),
            expiresAt: Date.now() + duration,
          });
          timeout = setTimeout(() => releasePrompt(false), duration);
          await db.advance(taskId, { state: "waiting_user" }, undefined, guard);
          const allow = await decision;
          if (paused) await paused;
          guard();
          if (!allow) throw new TaskError("DENIED");
          await db.advance(taskId, { state: "running" }, undefined, guard);
          guard();
          return true;
        },
      });
      if (paused) await paused;
      guard();
      if (prompt) throw new TaskError("DENIED");
      stopped = true;
      const values = checkedItems(result, count);
      await settle(
        {
          state: "succeeded",
          progress: { completed: count, total: count },
          result: "available",
        },
        values,
      );
    } catch (error) {
      if (ended || settling) return;
      if (stop) {
        await stop.catch(() => {});
        // A resolved adapter or an abort acknowledgement proves termination.
        stopped =
          signal.aborted &&
          (error === signal.reason ||
            (error instanceof TaskError && error.code === "STALE_CONTEXT"));
        await settle({ state: stopped ? "cancelled" : "interrupted" });
      } else if (
        signal.aborted ||
        (error instanceof TaskError && error.code === "STALE_CONTEXT")
      ) {
        await settle({ state: "interrupted" });
      } else {
        const denied = error instanceof TaskError && error.code === "DENIED";
        await settle({
          state: "failed",
          error: denied
            ? { code: "DENIED", message: "未获许可" }
            : { code: "NOT_READY", message: "任务执行失败" },
        });
      }
    }
  }

  function cancel() {
    if (stop) return stop;
    // Do not let a renewal mistake the pending stop for lost authority
    // while cancelling is being persisted. Keep the actual expiry armed.
    renewalVersion++;
    clearTimeout(renewal);
    if (lease && !settling) {
      // Freeze the actual cutoff while the stop write is pending. A failed
      // renewal must not override an adapter's subsequent acknowledgement.
      const remaining = lease.check();
      lease.signal.removeEventListener("abort", interrupt);
      lease.release();
      expiry = setTimeout(interrupt, Math.ceil(remaining));
    }
    stop = (async () => {
      try {
        const snapshot = await db.advance(taskId, { state: "cancelling" });
        teardown();
        if (!ended)
          stopTimeout = setTimeout(interrupt, deps.stopTimeoutMs ?? 5000);
        return pluginTaskCancelResultSchema.parse(snapshot);
      } catch {
        const current = pluginTaskCancelResultSchema.safeParse(
          db.tasks.get(taskId)?.snapshot,
        );
        if (current.success) return current.data;
        throw new TaskError("ACCESS_REVOKED");
      }
    })();
    return stop;
  }

  return {
    run,
    cancel,
    finish,
    interrupt,
    prompt: () => prompt,
    decide(id: string, allow: boolean) {
      guard();
      if (
        !prompt ||
        prompt.id !== id ||
        Date.now() >= prompt.expiresAt ||
        db.tasks.get(taskId)?.snapshot.state !== "waiting_user"
      )
        throw new TaskError("DENIED");
      releasePrompt(allow);
      changed();
    },
    suspend() {
      renewalVersion++;
      clearTimeout(renewal);
      // An abort listener can suspend synchronously during teardown.
      // Never park the adapter again while it is acknowledging that abort.
      if (!ended && !paused && !signal.aborted)
        paused = new Promise<void>((resolve) => {
          resume = resolve;
        });
    },
    refresh() {
      if (ended || signal.aborted || stop) return;
      try {
        guard();
      } catch {
        return interrupt();
      }
      if (paused) {
        restore();
        schedule();
      }
    },
  };
}
