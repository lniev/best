import {
  canUpdatePluginTask,
  PLUGIN_SDK_LIMITS,
  pluginParamsSchema,
  pluginResourcesSchema,
  pluginTaskResultPageSchema,
  pluginTaskSnapshotSchema,
  type PluginTaskResultPage,
} from "@best/contracts";
import type {
  StoredTask,
  TaskChange,
  TaskRecord,
} from "@best/workspace/plugin-tasks";
import { z } from "zod";
import { check } from "./protection";

const tag = z.string().regex(/^[a-f0-9]{64}$/);
const base = z.strictObject({ key: tag, fingerprint: tag });
const record = base.extend({
  target: pluginResourcesSchema.omit({ files: true }),
  createdAt: z.int().nonnegative(),
  snapshot: pluginTaskSnapshotSchema,
  anchor: z
    .strictObject({ conversationId: z.guid(), messageId: z.guid() })
    .optional(),
});
const value = z.union([
  record,
  base.extend({ status: z.enum(["not_accepted", "revoked"]) }),
]);
export const maxRecords = 512;

export function restore(
  data: unknown,
  userId: number,
): Map<string, StoredTask> {
  const rows = new Map<string, StoredTask>();
  const ids = new Set<string>();
  for (const row of z.array(value).max(maxRecords).parse(data)) {
    check(!rows.has(row.key));
    if ("snapshot" in row) {
      check(row.target.userId === userId && !ids.has(row.snapshot.taskId));
      check(row.snapshot.state !== "succeeded" || row.snapshot.progress);
      ids.add(row.snapshot.taskId);
    }
    rows.set(row.key, row);
  }
  return rows;
}

export function resultName(row: TaskRecord) {
  return JSON.stringify([row.key, row.snapshot.taskId, row.snapshot.seq]);
}

export function validateItems(
  raw: unknown,
  row: TaskRecord,
): PluginTaskResultPage["items"] {
  const { progress, state } = row.snapshot;
  check(
    state === "succeeded" && row.snapshot.result === "available" && progress,
  );
  check(Array.isArray(raw) && raw.length === progress.total);
  const items: PluginTaskResultPage["items"] = [];
  const size = PLUGIN_SDK_LIMITS.pageSize;
  for (let i = 0; i < raw.length; i += size) {
    const page = pluginTaskResultPageSchema.parse({
      items: raw.slice(i, i + size),
    });
    check(page.items[0]?.index === i + 1);
    items.push(...page.items);
  }
  return items;
}

export function plan(
  current: ReadonlyMap<string, StoredTask>,
  change: Exclude<TaskChange, { kind: "purge" }>,
  userId: number,
) {
  const rows = new Map(current);
  const remove: string[] = [];
  if (change.kind === "revoke") {
    const { installationId } = pluginParamsSchema.parse({
      installationId: change.installationId,
    });
    for (const [key, row] of rows) {
      if ("snapshot" in row && row.target.installationId === installationId) {
        remove.push(key);
        rows.set(key, { key, fingerprint: row.fingerprint, status: "revoked" });
      }
    }
    return { rows, remove };
  }
  if (change.kind === "create") {
    const row = value.parse(change.value);
    check(!rows.has(row.key) && rows.size < maxRecords);
    if ("snapshot" in row) {
      check(
        row.target.userId === userId &&
          row.snapshot.seq === 1 &&
          row.snapshot.state === "queued",
      );
      for (const old of rows.values())
        check(
          !("snapshot" in old) || old.snapshot.taskId !== row.snapshot.taskId,
        );
    }
    rows.set(row.key, row);
    return { rows, remove };
  }

  const row = record.parse(change.value);
  const old = rows.get(row.key);
  check(old && "snapshot" in old && old.snapshot.seq === change.expectedSeq);
  // Only the snapshot may change. In particular, never move a receipt to
  // another task, revision, author or chat anchor during a CAS.
  check(
    old.fingerprint === row.fingerprint &&
      old.createdAt === row.createdAt &&
      JSON.stringify(old.target) === JSON.stringify(row.target) &&
      JSON.stringify(old.anchor) === JSON.stringify(row.anchor) &&
      canUpdatePluginTask(old.snapshot, row.snapshot),
  );
  rows.set(row.key, row);
  if (
    row.snapshot.state === "succeeded" &&
    row.snapshot.result === "available"
  ) {
    return {
      rows,
      remove,
      write: { row, items: validateItems(change.items, row) },
    };
  }
  check(change.items === undefined);
  if (row.snapshot.state === "succeeded") remove.push(row.key);
  return { rows, remove };
}
