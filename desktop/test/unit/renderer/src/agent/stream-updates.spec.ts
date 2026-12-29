import { describe, expect, it } from "vitest";
import type {
  LocalAgentBridge,
  LocalSnapshot,
  LocalStreamBatch,
  LocalStreamUpdate,
  LocalTask,
} from "@best/desktop-sdk";
import { applyStreamBatch } from "../../../../../src/renderer/src/agent/stream-updates";
import { createAgentClient } from "../../../../../src/renderer/src/agent/client";
import { projectTaskMessages } from "../../../../../src/shared/task-parts";

const USER = 7;
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

function task(id: string, overrides: Partial<LocalTask> = {}): LocalTask {
  return {
    id,
    conversationId: id,
    projectId: id,
    modelId: "default",
    agentId: "codex",
    prompt: "work",
    createdAt: 1,
    status: "running",
    events: [],
    changes: [],
    ...overrides,
  };
}

function snapshot(revision: number, tasks: LocalTask[]): LocalSnapshot {
  return { userId: USER, revision, agents: [], projects: [], tasks };
}

function event(taskId: string, seq: number, text: string, from = 0) {
  return { taskId, from, event: { seq, kind: "output" as const, text } };
}

function batch(
  baseRevision: number,
  revision: number,
  changes: LocalStreamBatch["changes"],
  userId = USER,
): LocalStreamBatch {
  return { userId, baseRevision, revision, changes };
}

describe("applyStreamBatch", () => {
  it("keeps live speed independent of token usage, text ordering and other tabs", () => {
    const first = task(A, { usage: { used: 10, window: 100 } });
    const side = task(B);
    const rate = { phase: "generating", tokensPerSecond: 55.5 } as const;
    const state = applyStreamBatch(snapshot(0, [first, side]), batch(0, 3, [
      event(A, 1, "text"),
      { taskId: A, liveOutputRate: rate },
      event(A, 1, "-end", 4),
    ]))!;
    expect(state.tasks[0]).toMatchObject({ liveOutputRate: rate, usage: first.usage, events: [{ text: "text-end" }] });
    expect(state.tasks[1]).toBe(side);
    expect(first.liveOutputRate).toBeUndefined();
    expect(applyStreamBatch(state, batch(3, 4, [
      { taskId: B, liveOutputRate: { ...rate, tokensPerSecond: Infinity } },
    ]))).toBeUndefined();
  });
  it("extends a long Markdown part after the journal splits an answer at 64 Ki units", () => {
    const row = task(A, {
      partsVersion: 1,
      events: [
        { seq: 1, kind: "answer", text: "长".repeat(65536) },
        { seq: 2, kind: "answer", text: "🙂" },
      ],
    });
    row.partMessages = projectTaskMessages(row);
    const append = (from: number, text: string) => ({
      taskId: A, from, event: { seq: 2, kind: "answer" as const, text },
    });
    const result = applyStreamBatch(snapshot(0, [row]), batch(0, 2, [
      append(2, "a"), append(3, "b"),
    ]))!;
    const answer = result.tasks[0];
    expect(answer.partMessages?.[0]).toBe(row.partMessages[0]);
    expect(answer.partMessages?.[1].parts[0].id).toBe(row.partMessages[1].parts[0].id);
    expect(answer.partMessages).toEqual(projectTaskMessages(answer));
    const start = "\ue200visual";
    const partial = applyStreamBatch(result, batch(2, 3, [append(4, start)]))!;
    const completed = applyStreamBatch(partial, batch(3, 4, [
      append(4 + start.length, 'ize\ue202{"path":"long.html"}\ue201尾'),
    ]))!;
    const final = completed.tasks[0];
    expect(final.partMessages).toEqual(projectTaskMessages(final));
    expect(final.partMessages?.[1].parts[1]).toMatchObject({ type: "visualization", name: "long.html" });
  });

  it("appends a UTF-16 batch once and falls back to projection across preview boundaries", () => {
    const row = task(A, {
      partsVersion: 1,
      events: [{ seq: 1, kind: "answer", text: "🙂" }],
    });
    row.partMessages = projectTaskMessages(row);
    const answer = (text: string, from: number) => ({
      taskId: A, from, event: { seq: 1, kind: "answer" as const, text },
    });
    const first = applyStreamBatch(snapshot(0, [row]), batch(0, 2, [answer("a", 2), answer("b", 3)]))!;
    expect(first.tasks[0].partMessages?.[0]).toBe(row.partMessages[0]);
    expect(first.tasks[0].partMessages?.[1].parts[0]).toMatchObject({ text: "🙂ab" });
    expect(row.partMessages[1].parts[0]).toMatchObject({ text: "🙂" });
    const prefix = "\ue200visual";
    const partial = applyStreamBatch(first, batch(2, 3, [answer(prefix, 4)]))!;
    expect(partial.tasks[0].partMessages?.[1].parts).toMatchObject([{ text: "🙂ab" }]);
    const complete = applyStreamBatch(partial, batch(3, 4, [
      answer('ize\ue202{"path":"demo.html"}\ue201后', 4 + prefix.length),
    ]))!;
    expect(complete.tasks[0].partMessages?.[1].parts).toMatchObject([
      { text: "🙂ab" }, { type: "visualization", name: "demo.html" }, { text: "后" },
    ]);
    expect(complete.tasks[0].partMessages).toEqual(projectTaskMessages(complete.tasks[0]));
  });
  it("merges multiple slices of one task and preserves untouched tasks", () => {
    const held = snapshot(3, [
      task(A, { events: [{ seq: 1, kind: "output", text: "ab" }] }),
      task(B),
    ]);
    const next = applyStreamBatch(
      held,
      batch(3, 6, [event(A, 1, "cd", 2), event(A, 1, "ef", 4), event(A, 2, "g")]),
    );
    expect(next?.revision).toBe(6);
    expect(next?.tasks[0]?.events).toEqual([
      { seq: 1, kind: "output", text: "abcdef" },
      { seq: 2, kind: "output", text: "g" },
    ]);
    // Untouched task keeps its identity; the snapshot and task array are new.
    expect(next?.tasks[1]).toBe(held.tasks[1]);
    expect(next).not.toBe(held);
    expect(next?.tasks).not.toBe(held.tasks);
    expect(held.tasks[0]?.events[0]?.text).toBe("ab");
    expect(held.revision).toBe(3);
  });

  it("copies only the changed task when a usage change is applied", () => {
    const held = snapshot(1, [task(A), task(B)]);
    const next = applyStreamBatch(
      held,
      batch(1, 2, [{ taskId: A, usage: { input: 1, output: 2, total: 3 } }]),
    );
    expect(next?.tasks[0]?.usage).toEqual({ input: 1, output: 2, total: 3 });
    expect(next?.tasks[0]).not.toBe(held.tasks[0]);
    expect(next?.tasks[1]).toBe(held.tasks[1]);
    expect(held.tasks[0]?.usage).toBeUndefined();
  });

  it("returns a new snapshot for an empty revision step without touching tasks", () => {
    const held = snapshot(4, [task(A)]);
    const next = applyStreamBatch(held, batch(4, 4, []));
    expect(next).not.toBe(held);
    expect(next?.revision).toBe(4);
    expect(next?.tasks[0]).toBe(held.tasks[0]);
  });

  it("accepts an identical usage update as a fresh copy of that task", () => {
    const usage = { input: 1, output: 2, total: 3 };
    const held = snapshot(1, [task(A, { usage }), task(B)]);
    const next = applyStreamBatch(held, batch(1, 2, [{ taskId: A, usage: { input: 1, output: 2, total: 3 } }]));
    expect(next?.tasks[0]?.usage).toEqual(usage);
    expect(next?.tasks[0]).not.toBe(held.tasks[0]);
    expect(next?.tasks[1]).toBe(held.tasks[1]);
  });

  it("isolates tasks across a single batch", () => {
    const held = snapshot(1, [task(A), task(B)]);
    const next = applyStreamBatch(held, batch(1, 2, [event(A, 1, "x")]));
    expect(next?.tasks[0]?.events).toEqual([{ seq: 1, kind: "output", text: "x" }]);
    expect(next?.tasks[1]).toBe(held.tasks[1]);
    expect(held.tasks[0]?.events).toEqual([]);
  });

  it("rejects mismatched base revision, account, offsets and sequence", () => {
    const held = snapshot(2, [
      task(A, { events: [{ seq: 1, kind: "output", text: "abc" }] }),
    ]);
    // Base revision does not match the held snapshot.
    expect(applyStreamBatch(held, batch(1, 2, [event(A, 1, "z")]))).toBeUndefined();
    // Account does not match.
    expect(applyStreamBatch(held, batch(2, 3, [event(A, 1, "z")], USER + 1))).toBeUndefined();
    // Offset must continue exactly where the held text ends.
    expect(applyStreamBatch(held, batch(2, 3, [event(A, 1, "z", 2)]))).toBeUndefined();
    // A new frame must follow the held sequence.
    expect(applyStreamBatch(held, batch(2, 3, [event(A, 1, "z", 0)]))).toBeUndefined();
    // A continuation must target the last held item and its seq.
    expect(applyStreamBatch(held, batch(2, 3, [event(A, 2, "z", 3)]))).toBeUndefined();
    // Change count must equal revision - baseRevision.
    expect(applyStreamBatch(held, batch(2, 4, [event(A, 1, "z")]))).toBeUndefined();
    // A finished task is not updated.
    const done = snapshot(2, [task(A, { status: "completed" })]);
    expect(applyStreamBatch(done, batch(2, 3, [event(A, 1, "z")]))).toBeUndefined();
    // Unknown task.
    expect(applyStreamBatch(held, batch(2, 3, [event(B, 1, "z")]))).toBeUndefined();
    // The original state is never mutated.
    expect(held.tasks[0]?.events[0]?.text).toBe("abc");
  });
});

describe("createAgentClient", () => {
  // A minimal update channel: snapshots and updates are answered explicitly
  // so a test can choose what is in flight while a notification arrives.
  function channel() {
    const listeners = new Set<() => void>();
    const snaps: Array<(s: LocalSnapshot) => void> = [];
    const updates: Array<{
      cursor: { userId: number; revision: number };
      reply: (u: LocalStreamUpdate) => void;
    }> = [];
    const bridge = {
      request: async (command: { op: string }): Promise<LocalSnapshot> => {
        if (command.op !== "snapshot") throw new Error("unexpected command");
        return new Promise((resolve) => snaps.push(resolve));
      },
      updates: (cursor: { userId: number; revision: number }) =>
        new Promise<LocalStreamUpdate>((resolve) => updates.push({ cursor, reply: resolve })),
      onChange(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as LocalAgentBridge;
    return {
      bridge,
      snaps,
      updates,
      notify() {
        for (const listener of listeners) listener();
      },
    };
  }

  const tick = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  it("does not drop a notification that arrives while an older read is in flight", async () => {
    const c = channel();
    const client = createAgentClient(c.bridge, USER, () => true);
    client.subscribe(() => {});
    expect(c.snaps).toHaveLength(1);
    c.snaps.shift()!(snapshot(1, [task(A)]));
    await tick();
    expect(client.snapshot().snapshot?.revision).toBe(1);

    // A notification starts an incremental read from revision 1.
    c.notify();
    await tick();
    expect(c.updates).toHaveLength(1);
    expect(c.updates[0]!.cursor).toEqual({ userId: USER, revision: 1 });

    // While that read is still in flight, another notification arrives.
    c.notify();
    await tick();
    // The client must not issue a second concurrent update read.
    expect(c.updates).toHaveLength(1);

    // The first read completes with the change for revision 2 only.
    c.updates.shift()!.reply({
      batch: batch(1, 2, [event(A, 1, "xy")]),
    });
    await tick();
    expect(client.snapshot().snapshot?.revision).toBe(2);
    expect(client.snapshot().snapshot?.tasks[0]?.events[0]?.text).toBe("xy");

    // The deferred notification must now cause another read from revision 2,
    // so the later change (revision 3) is not lost.
    expect(c.updates).toHaveLength(1);
    expect(c.updates[0]!.cursor).toEqual({ userId: USER, revision: 2 });
    c.updates.shift()!.reply({
      batch: batch(2, 3, [event(A, 1, "z", 2)]),
    });
    await tick();
    expect(client.snapshot().snapshot?.revision).toBe(3);
    expect(client.snapshot().snapshot?.tasks[0]?.events[0]?.text).toBe("xyz");
  });

  it("falls back to a snapshot when a batch cannot be applied", async () => {
    const c = channel();
    const client = createAgentClient(c.bridge, USER, () => true);
    client.subscribe(() => {});
    c.snaps.shift()!(snapshot(1, [task(A)]));
    await tick();

    // The update read returns a batch that does not continue the held base.
    c.notify();
    await tick();
    expect(c.updates).toHaveLength(1);
    c.updates.shift()!.reply({ batch: batch(0, 1, [event(A, 1, "bad")]) });
    await tick();

    // applyStreamBatch rejects it, so the client requests a full snapshot.
    expect(c.snaps).toHaveLength(1);
    c.snaps.shift()!(snapshot(5, [task(A, { events: [{ seq: 1, kind: "output", text: "full" }] })]));
    await tick();
    expect(client.snapshot().snapshot?.revision).toBe(5);
    expect(client.snapshot().snapshot?.tasks[0]?.events[0]?.text).toBe("full");
  });

  it("reloads through a fresh snapshot", async () => {
    const c = channel();
    const client = createAgentClient(c.bridge, USER, () => true);
    client.subscribe(() => {});
    c.snaps.shift()!(snapshot(1, [task(A)]));
    await tick();
    expect(client.snapshot().snapshot?.revision).toBe(1);

    // reload forces a full snapshot read even though `updates` exists.
    client.reload();
    await tick();
    expect(c.snaps).toHaveLength(1);
    expect(c.updates).toHaveLength(0);
    c.snaps.shift()!(snapshot(9, [task(A, { events: [{ seq: 1, kind: "output", text: "new" }] })]));
    await tick();
    expect(client.snapshot().snapshot?.revision).toBe(9);
    expect(client.snapshot().snapshot?.tasks[0]?.events[0]?.text).toBe("new");
  });
});
