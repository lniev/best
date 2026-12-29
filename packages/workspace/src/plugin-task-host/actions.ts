import { pluginSdkIdSchema } from "@best/contracts";
import { z } from "zod";
import {
  TaskError,
  type Anchor,
  type TaskHost,
  type TaskRow,
} from "../plugin-tasks";
import { requireLive, type Authority } from "./authority";
import type {
  PluginTaskActions,
  PluginTaskCommand,
  PluginTaskRow,
  PluginTaskCard,
} from "./types";

export const anchorSchema = z.strictObject({
  conversationId: z.uuid(),
  messageId: z.uuid(),
});
const taskId = pluginSdkIdSchema;
const commandSchema = z.union([
  z.strictObject({ kind: z.enum(["stop", "clear"]), taskId }),
  z.strictObject({
    kind: z.literal("decide"),
    taskId,
    promptId: pluginSdkIdSchema,
    allow: z.boolean(),
  }),
]);

export function matchesAnchor(row: TaskRow, a: Anchor) {
  return (
    row.anchor?.conversationId === a.conversationId &&
    row.anchor.messageId === a.messageId
  );
}

export function findRow(kernel: TaskHost, id: string) {
  const row = kernel.list().find((r) => r.snapshot.taskId === id);
  if (!row) throw new TaskError("DENIED");
  return row;
}

function card({ snapshot, canOpen }: TaskRow): PluginTaskCard {
  const { state, taskId, seq, progress } = snapshot;
  return Object.freeze({
    state,
    taskId,
    seq,
    canOpen,
    ...(progress
      ? { percent: Math.floor((100 * progress.completed) / progress.total) }
      : {}),
  });
}

function project(row: TaskRow): PluginTaskRow {
  const { snapshot, operation, canRead, canCancel, prompt, target } = row;
  return Object.freeze({
    ...card(row),
    installationId: target.installationId,
    operation,
    canRead,
    canCancel,
    ...(prompt ? { prompt } : {}),
    ...(snapshot.state === "succeeded" ? { result: snapshot.result } : {}),
  });
}

function check(row: TaskRow, action: PluginTaskCommand) {
  const allowed =
    action.kind === "decide"
      ? row.prompt?.id === action.promptId && row.prompt.expiresAt > Date.now()
      : action.kind === "stop"
        ? row.canCancel
        : row.canRead;
  if (!allowed) throw new TaskError("DENIED");
}

export function actions(
  kernel: TaskHost,
  auth: Authority,
  active: (signal: AbortSignal) => AbortSignal,
): PluginTaskActions {
  const projections = new WeakMap<
    readonly TaskRow[],
    readonly PluginTaskRow[]
  >();
  return {
    watch: kernel.watch,
    list() {
      const rows = kernel.list();
      const previous = projections.get(rows);
      if (previous) return previous;
      const display = Object.freeze(rows.map(project));
      projections.set(rows, display);
      return display;
    },
    async cards(input, signal) {
      const anchor = anchorSchema.safeParse(input);
      if (!anchor.success) throw new TaskError("INVALID_REQUEST");
      const life = active(signal);
      requireLive(life);
      // Do not fetch conversation history for every visible message on each
      // progress tick. Only a possible match needs a fresh ownership check.
      if (!kernel.list().some((row) => matchesAnchor(row, anchor.data)))
        return Object.freeze([]);
      const checked = await kernel.anchor(anchor.data, life);
      requireLive(life);
      return Object.freeze(
        kernel
          .list()
          .filter((row) => matchesAnchor(row, checked))
          .map(card),
      );
    },
    async command(raw, signal) {
      const parsed = commandSchema.safeParse(raw);
      if (!parsed.success) throw new TaskError("INVALID_REQUEST");
      const action = Object.freeze(parsed.data);
      const life = active(signal);
      requireLive(life);
      const { taskId } = action;
      check(findRow(kernel, taskId), action);
      const invalid = new AbortController();
      const stopWatching = kernel.watch(() => {
        try {
          check(findRow(kernel, taskId), action);
        } catch {
          invalid.abort();
        }
      });
      try {
        if (
          !(await auth.approve(action, AbortSignal.any([life, invalid.signal])))
        )
          throw new TaskError("DENIED");
      } finally {
        stopWatching();
      }
      requireLive(life);
      check(findRow(kernel, taskId), action);
      if (action.kind === "decide")
        return kernel.decide(taskId, action.promptId, action.allow);
      if (action.kind === "clear") return kernel.clearResult(taskId);
      await kernel.stop(taskId);
    },
    async readResult({ taskId, cursor, limit }, signal) {
      const life = active(signal);
      requireLive(life);
      const row = findRow(kernel, taskId);
      if (!row.canRead) {
        if (
          row.snapshot.state === "succeeded" &&
          row.snapshot.result === "expired"
        )
          throw new TaskError("RESULT_EXPIRED");
        throw new TaskError("DENIED");
      }
      // A one-shot trusted binding reuses the kernel's cursor, revision and
      // result checks. No platform store handles or raw rows leave this layer.
      const reader = kernel.bind({
        target: row.target,
        instanceId: crypto.randomUUID().replaceAll("-", ""),
        signal: life,
        resumeTaskId: taskId,
      });
      try {
        const page = await reader.readResult({ taskId, cursor, limit });
        requireLive(life);
        if (!findRow(kernel, taskId).canRead) throw new TaskError("DENIED");
        return page;
      } finally {
        reader.disconnect();
      }
    },
  };
}
