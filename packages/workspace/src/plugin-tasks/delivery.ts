import {
  PLUGIN_SDK_LIMITS,
  pluginTaskResultPageSchema,
  type PluginTaskSnapshot,
} from "@best/contracts";
import { token } from "./execution";
import {
  TaskError,
  type TaskRecord,
  type TaskStore,
  type ViewBinding,
} from "./types";

export type View = ViewBinding & {
  disconnect(): void;
  accepting?: string;
};

export function deliveryFor(
  store: TaskStore,
  allowedTask: (
    view: View,
    id: string,
    action: "tasks.observe" | "tasks.readResult",
  ) => TaskRecord,
) {
  const delivery = new Set<() => void>();
  const cursors = new Map<
    string,
    { id: string; seq: number; offset: number }
  >();

  function subscribe(
    v: View,
    id: string,
    after: number,
    emit: (s: PluginTaskSnapshot) => void,
  ) {
    const r = allowedTask(v, id, "tasks.observe");
    if (!Number.isSafeInteger(after) || after < 0 || after > r.snapshot.seq)
      throw new TaskError("INVALID_REQUEST");
    if (delivery.size >= 128) throw new TaskError("NOT_READY");
    function detach() {
      delivery.delete(send);
      v.signal.removeEventListener("abort", detach);
    }
    function send() {
      if (!delivery.has(send)) return;
      try {
        const next = allowedTask(v, id, "tasks.observe").snapshot;
        if (next.seq <= after) return;
        after = next.seq;
        emit(next);
      } catch {
        detach();
      }
    }
    v.signal.addEventListener("abort", detach, { once: true });
    delivery.add(send);
    queueMicrotask(send);
    return detach;
  }

  function result(v: View, id: string) {
    const { snapshot } = allowedTask(v, id, "tasks.readResult");
    if (snapshot.state !== "succeeded" || !snapshot.progress)
      throw new TaskError("NOT_READY");
    if (snapshot.result === "expired") throw new TaskError("RESULT_EXPIRED");
    return { seq: snapshot.seq, count: snapshot.progress.total };
  }

  async function read(
    v: View,
    id: string,
    cursor: string | undefined,
    limit: number,
  ) {
    const { seq, count } = result(v, id);
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > PLUGIN_SDK_LIMITS.pageSize
    )
      throw new TaskError("INVALID_REQUEST");
    let offset = 0;
    if (cursor !== undefined) {
      const ref = cursors.get(cursor);
      if (!ref || ref.id !== id || ref.seq !== seq)
        throw new TaskError("INVALID_REQUEST");
      offset = ref.offset;
    }
    const items = await store.read(id, offset, limit).catch(() => {
      throw new TaskError("NOT_READY");
    });
    if (result(v, id).seq !== seq) throw new TaskError("RESULT_EXPIRED");
    const page = pluginTaskResultPageSchema.safeParse({ items });
    if (
      !page.success ||
      page.data.items.length !== Math.min(limit, count - offset) ||
      page.data.items[0]?.index !== offset + 1
    )
      throw new TaskError("NOT_READY");
    if (offset + limit < count) {
      const nextCursor = token();
      if (cursors.size >= 1024) cursors.delete(cursors.keys().next().value!);
      cursors.set(nextCursor, { id, seq, offset: offset + limit });
      page.data.nextCursor = nextCursor;
    }
    return page.data;
  }

  return {
    subscribe,
    read,
    notify() {
      for (const send of [...delivery]) send();
    },
    clear(id?: string) {
      if (!id) cursors.clear();
      else
        for (const [cursor, entry] of cursors)
          if (entry.id === id) cursors.delete(cursor);
    },
  };
}
