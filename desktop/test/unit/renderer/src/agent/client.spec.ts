import { expect, it, vi } from "vitest";
import type { LocalAgentBridge, LocalSnapshot } from "@best/desktop-sdk";
import { codexThreadBlockedMessages } from "@best/contracts";
import { LOCAL_PROFILE_ID } from "../../../../../src/shared/local-profile";
import { resolveSelection } from "../../../../../src/renderer/src/agent/selection";
import {
  createAgentClient,
  currentAgentSession,
} from "../../../../../src/renderer/src/agent/client";

const member = { status: "authenticated", user: { id: 7, username: "test" } } as const;
const loading = { status: "loading", user: null } as const;

const followUp = {
  op: "start", projectId: "project", conversationId: "existing", taskId: "new",
  agentId: "codex", modelId: "default", prompt: "继续",
} as const;

async function refusalFixture() {
  const snapshot: LocalSnapshot = {
    userId: 7, revision: 3, agents: [], projects: [],
    tasks: [{
      id: "old", projectId: "project", conversationId: "existing", agentId: "codex",
      modelId: "default", prompt: "历史", createdAt: 1, status: "completed", events: [], changes: [],
    }],
  };
  const request = vi.fn().mockResolvedValue(snapshot);
  const client = createAgentClient({
    request, onChange: () => () => {},
  } as unknown as LocalAgentBridge, 7, () => true);
  const dispose = client.subscribe(() => {});
  await Promise.resolve();
  const blocked = vi.fn();
  return { client, request, blocked, dispose, snapshot };
}

it("rejects stale answers and never interchanges approvals with answers", async () => {
  const { client, request, snapshot, dispose } = await refusalFixture();
  const submit = { op: "answerQuestions" as const, approvalId: "live", answers: [{ selected: [1] }] };
  const decision = { op: "decide", approvalId: "live", choice: "once" } as const;
  snapshot.approval = { id: "live", taskId: "old", title: "执行命令", source: "Claude Code", detail: "" };
  await client.send(submit);
  snapshot.approval.questions = [{
    header: "范围", question: "要保留吗？", multiSelect: false,
    options: [{ label: "保留", description: "" }, { label: "精简", description: "" }],
  }];
  await client.send(decision);
  await client.send({ ...submit, approvalId: "previous" });
  expect(request).toHaveBeenCalledTimes(1);
  await client.send(submit);
  expect(request.mock.calls[1][0]).toEqual(submit);
  dispose();
});

it.each(["busy", "closing"] as const)("routes a confirmed %s refusal to the sending composer only", async (state) => {
  const { client, request, blocked, dispose, snapshot } = await refusalFixture();
  const prefix = state === "busy" ? "Error: " : "";
  request.mockRejectedValueOnce(new Error(prefix + codexThreadBlockedMessages[state]));
  const command = state === "closing" ? { ...followUp, side: true as const } : followUp;
  expect(await client.send(command, blocked)).toBeUndefined();
  expect(blocked).toHaveBeenCalledExactlyOnceWith(state);
  expect(client.snapshot().error).toBeUndefined();
  expect(client.snapshot().pending).toBeUndefined();
  expect(client.snapshot().snapshot).toBe(snapshot);
  expect(request.mock.calls.map(([command]) => command.op)).toEqual(["snapshot", "start", "snapshot"]);
  dispose();
});

it("keeps ambiguous errors, different operations and unhandled refusals in the normal error path", async () => {
  const { client, request, blocked, dispose } = await refusalFixture();
  const busy = codexThreadBlockedMessages.busy;
  for (const [command, reason] of [
    [followUp, busy + "请核对记录"],
    [followUp, "传输失败"],
    [{ ...followUp, agentId: "kimi" }, busy],
    [{ ...followUp, conversationId: undefined }, busy],
    [{ ...followUp, queue: true }, busy],
    [{ op: "pick" }, busy],
  ] as const) {
    request.mockRejectedValueOnce(new Error(reason));
    await client.send(command, blocked);
    expect(client.snapshot().error).toBe(reason);
  }
  request.mockRejectedValueOnce(new Error(busy));
  await client.send(followUp);
  expect(client.snapshot().error).toBe(busy);
  expect(blocked).not.toHaveBeenCalled();
  dispose();
});

it("does not pass a late preflight refusal to a disposed session", async () => {
  const { client, request, blocked, dispose } = await refusalFixture();
  const pending = Promise.withResolvers<LocalSnapshot>();
  request.mockReturnValueOnce(pending.promise);
  const result = client.send(followUp, blocked);
  dispose();
  pending.reject(new Error(codexThreadBlockedMessages.closing));
  await result;
  expect(blocked).not.toHaveBeenCalled();
  expect(client.snapshot()).toEqual({});
});

it("retries a locked initial read, then stops after success or disposal", async () => {
  vi.useFakeTimers();
  try {
    const state = { userId: 7, revision: 3, agents: [], projects: [], tasks: [] };
    const request = vi.fn()
      .mockRejectedValueOnce(new Error("EVERON_HISTORY_BUSY"))
      .mockResolvedValueOnce(state)
      .mockRejectedValueOnce(new Error("EVERON_HISTORY_BUSY"));
    const client = createAgentClient({
      request, onChange: () => () => {},
    } as unknown as LocalAgentBridge, 7, () => true);
    const dispose = client.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(1);
    expect(client.snapshot().error).toContain("另一个 Everon");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.snapshot().snapshot).toEqual(state);
    expect(request).toHaveBeenCalledTimes(2);
    dispose();
    const stop = client.subscribe(() => {});
    await vi.advanceTimersByTimeAsync(1);
    stop();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(request.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ op: "snapshot" }]));
  } finally {
    vi.useRealTimers();
  }
});

it("retains only display labels across background snapshots, scoped to each Agent and session", async () => {
  const fallback = { id: "default", name: "默认" };
  const base: LocalSnapshot = {
    userId: LOCAL_PROFILE_ID, revision: 1, projects: [], tasks: [],
    agents: [{
      id: "kimi", name: "Kimi Code", available: true, resume: true,
      modelsLoaded: true, defaultModelId: "flash",
      models: [fallback, { id: "flash", name: "K3.2 Flash" }, { id: "other", name: "K3.2 Pro" }],
    }, {
      id: "codex", name: "Codex", available: true, resume: true,
      modelsLoaded: true, defaultModelId: "flash",
      models: [fallback, { id: "flash", name: "Different model" }],
    }],
  };
  const pending: LocalSnapshot = {
    ...base, revision: 2,
    agents: base.agents.map(agent => ({
      ...agent, modelsLoaded: false, modelsRefreshing: true,
      defaultModelId: "default", models: [fallback],
    })),
  };
  let next = base;
  const client = createAgentClient({
    request: async () => next,
    onChange: () => () => {},
  } as unknown as LocalAgentBridge, base.userId, () => true);
  const unsubscribe = client.subscribe(() => {});
  await Promise.resolve();
  const accept = async (snapshot: LocalSnapshot) => {
    next = snapshot;
    client.reload();
    await Promise.resolve();
    return client.snapshot().labels;
  };
  const labels = await accept(pending);
  const draft = resolveSelection(pending, { agentId: "kimi" }, labels);
  expect(draft.displayName).toBe("K3.2 Flash");
  expect(draft.model).toBeUndefined();
  expect(draft.models).toEqual([fallback]);
  expect(draft.unavailable).toBeUndefined();
  expect(draft.pinnedDraft).toEqual({ agentId: "kimi", modelId: "flash" });
  const pinned = draft.pinnedDraft!;
  expect(resolveSelection(pending, pinned, labels).pinnedDraft).toBeUndefined();
  expect(resolveSelection(pending, { agentId: "kimi", modelId: "other" }, labels).displayName).toBe("K3.2 Pro");
  expect(resolveSelection(pending, { agentId: "codex" }, labels).displayName).toBe("Different model");
  expect(resolveSelection(pending, { agentId: "kimi", modelId: "default" }, labels).model).toEqual(fallback);

  const again = await accept({ ...pending, revision: 3, agents: [...pending.agents] });
  expect(again?.get("kimi")).toBe(labels?.get("kimi"));
  const failed = {
    ...pending, revision: 4,
    agents: pending.agents.map(agent => ({ ...agent, modelsRefreshing: undefined })),
  };
  expect(await accept(failed)).toBeUndefined();
  expect(resolveSelection(failed, pinned)).toMatchObject({
    model: undefined, unavailable: "暂时无法核验模型，请刷新模型列表。",
  });
  const removed = { ...failed, agents: failed.agents.map(agent => ({ ...agent, modelsLoaded: true })) };
  expect(resolveSelection(removed, pinned)).toMatchObject({
    model: undefined, unavailable: "所选模型不可用，请重新选择模型。",
  });
  expect(resolveSelection(base, pinned).model?.name).toBe("K3.2 Flash");
  await accept({ ...base, revision: 5 });
  expect(await accept({ ...pending, revision: 6 })).toBeDefined();
  expect(await accept({ ...pending, userId: member.user.id, revision: 7 })).toBeUndefined();
  expect(client.snapshot().snapshot).toBeUndefined();
  unsubscribe();
});

it.each(["anonymous", "error"] as const)(
  "only accepts a current %s snapshot for the dedicated local profile",
  (status) => {
    const session = { status, user: null };
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, session)).toBe(true);
    expect(currentAgentSession(LOCAL_PROFILE_ID, false, session, session)).toBe(false);
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, { ...session })).toBe(false);
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, member)).toBe(false);
    expect(currentAgentSession(LOCAL_PROFILE_ID, true, session, undefined)).toBe(false);
    expect(currentAgentSession(member.user.id, true, session, session)).toBe(false);
  },
);

it("keeps signed-in IPC bound to the exact account and never opens a profile while restoring", () => {
  expect(currentAgentSession(LOCAL_PROFILE_ID, true, loading, loading)).toBe(false);
  expect(currentAgentSession(LOCAL_PROFILE_ID, true, member, member)).toBe(false);
  expect(currentAgentSession(7, true, member, member)).toBe(false);
  expect(currentAgentSession(7, false, member, member)).toBe(true);
  expect(currentAgentSession(8, false, member, member)).toBe(false);
  expect(currentAgentSession(7, false, member, { ...member })).toBe(false);
});

it("accepts device history and local commands in the same anonymous session", async () => {
  const session = { status: "anonymous", user: null } as const;
  const local = { userId: LOCAL_PROFILE_ID, revision: 1, agents: [], projects: [], tasks: [] };
  const request = vi.fn().mockResolvedValueOnce(local).mockResolvedValueOnce({
    ...local, revision: 2, defaultAgentId: "codex",
  });
  const bridge = { request, onChange: () => () => {} } as unknown as LocalAgentBridge;
  const client = createAgentClient(bridge, LOCAL_PROFILE_ID, () =>
    currentAgentSession(LOCAL_PROFILE_ID, true, session, session),
  );
  const unsubscribe = client.subscribe(() => {});
  await Promise.resolve();
  expect(client.snapshot().snapshot).toEqual(local);
  const command = { op: "defaultAgent", agentId: "codex" } as const;
  expect((await client.send(command))?.defaultAgentId).toBe("codex");
  expect(request.mock.calls).toEqual([[{ op: "snapshot" }], [command]]);
  unsubscribe();
});

it("discards an in-flight device profile response and refuses commands after sign-in", async () => {
  const session = { status: "anonymous", user: null } as const;
  let current: typeof session | typeof member = session;
  const pending = Promise.withResolvers<LocalSnapshot>();
  const request = vi.fn(() => pending.promise);
  const bridge = { request, onChange: () => () => {} } as unknown as LocalAgentBridge;
  const client = createAgentClient(bridge, LOCAL_PROFILE_ID, () =>
    currentAgentSession(LOCAL_PROFILE_ID, true, session, current),
  );
  const notify = vi.fn();
  const unsubscribe = client.subscribe(notify);
  expect(request).toHaveBeenCalledExactlyOnceWith({ op: "snapshot" });
  current = member;
  pending.resolve({ userId: LOCAL_PROFILE_ID, revision: 1, agents: [], projects: [], tasks: [] });
  await pending.promise;
  expect(notify).not.toHaveBeenCalled();
  expect(client.snapshot().snapshot).toBeUndefined();
  await client.send({ op: "pick" });
  expect(request).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("rejects an account snapshot returned by the device bridge", async () => {
  const wrong = { userId: member.user.id, revision: 1, agents: [], projects: [], tasks: [] };
  const bridge = {
    request: async () => wrong,
    onChange: () => () => {},
  } as unknown as LocalAgentBridge;
  const client = createAgentClient(bridge, LOCAL_PROFILE_ID, () => true);
  const unsubscribe = client.subscribe(() => {});
  await Promise.resolve();
  expect(client.snapshot().snapshot).toBeUndefined();
  expect(client.snapshot().error).toContain("登录状态已变化");
  unsubscribe();
});
