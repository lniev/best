import { it, expect } from "vitest";
import type {
  LocalAgentInfo,
  LocalSnapshot,
  LocalTask,
} from "@best/desktop-sdk";
import {
  restoreSelection,
  resolveSelection,
  selectedAgentId,
  steerTarget,
} from "../../../../../src/renderer/src/agent/selection";
import { conversationPermissions } from "../../../../../src/renderer/src/agent/permissions";
import { effectiveOptions } from "../../../../../src/renderer/src/agent/model-options";

const agent = (overrides: Partial<LocalAgentInfo>): LocalAgentInfo => ({
  id: "codex",
  name: "Agent",
  available: true,
  resume: true,
  enabled: true,
  models: [{ id: "default", name: "default" }],
  ...overrides,
});

const task = (overrides: Partial<LocalTask>): LocalTask => ({
  id: "t1",
  projectId: "p",
  conversationId: "h",
  agentId: "codex",
  modelId: "default",
  status: "completed",
  events: [],
  changes: [],
  createdAt: 1,
  prompt: "turn",
  ...overrides,
});

const base: LocalSnapshot = {
  userId: 1,
  revision: 1,
  defaultAgentId: "codex",
  agents: [
    agent({
      id: "codex",
      name: "Codex",
      models: [
        { id: "gpt", name: "GPT", efforts: ["high"], supportsFast: true },
      ],
    }),
    agent({
      id: "kimi",
      name: "Kimi",
      models: [{ id: "k2", name: "K2", efforts: ["low"] }],
    }),
    agent({ id: "best-local", name: "Best Local" }),
  ],
  projects: [
    {
      id: "p",
      name: "demo",
      kind: "folder",
      authorized: true,
      favorite: false,
      lastOpenedAt: 0,
    },
  ],
  tasks: [
    task({
      id: "c1",
      agentId: "codex",
      modelId: "gpt",
      permission: "full-access",
      effort: "high",
      fast: true,
      status: "running",
    }),
  ],
  activeProjectId: "p",
  activeConversationId: "h",
};

it("selectedAgentId prefers the choice, else the nearest turn, keeping best-local", () => {
  const tasks = [
    task({ id: "a", agentId: "codex" }),
    task({ id: "b", agentId: "kimi" }),
  ];
  expect(selectedAgentId({ tasks }, "h")).toBe("kimi");
  expect(
    selectedAgentId(
      { tasks, agentChoices: [{ conversationId: "h", agentId: "codex" }] },
      "h",
    ),
  ).toBe("codex");
  expect(
    selectedAgentId({ tasks: [task({ agentId: "best-local" })] }, "h"),
  ).toBe("best-local");
});

it("restoreSelection restores the chosen agent for an existing conversation", () => {
  const next: LocalSnapshot = {
    ...base,
    agentChoices: [{ conversationId: "h", agentId: "kimi" }],
  };
  const restored = restoreSelection(next);
  expect(restored.agentId).toBe("kimi");
  expect(restored.conversationId).toBe("h");
  expect(resolveSelection(next, restored).agent?.id).toBe("kimi");
  expect(resolveSelection(base, restored).agent?.id).toBe("codex");
});

it("scopes steering and queued turns to the selected conversation while preserving project guards", () => {
  const main = task({ id: "main", status: "running", steerable: true });
  const side = task({
    id: "side",
    conversationId: "s",
    status: "running",
    steerable: true,
  });
  const snapshot = {
    ...base,
    tasks: [
      main,
      side,
      task({ id: "next", status: "queued" }),
      ...Array.from({ length: 5 }, (_, index) =>
        task({ id: "other" + index, conversationId: "thread" + index, status: "waiting" }),
      ),
    ],
  };
  for (const agentId of ["kimi", "codex"] as const) {
    const draft = resolveSelection(snapshot, {
      projectId: "p",
      agentId,
      modelId: agentId === "kimi" ? "k2" : "gpt",
    });
    expect(draft.agent?.id).toBe(agentId);
    expect(draft.running).toBeUndefined();
    expect(draft.pending).toBe(false);
    expect(draft.queueable).toBe(false);
    expect(draft.executing).toHaveLength(7);
    expect(draft.unavailable).toBeUndefined();
    expect(draft.projectBusy).toBe(true);
  }
  const current = resolveSelection(snapshot, {
    projectId: "p",
    conversationId: "s",
  });
  expect(current.running).toBe(side);
  expect(current.queueable).toBe(true);
  expect(current.queued).toHaveLength(0);
  expect(resolveSelection(snapshot, restoreSelection(snapshot)).running).toBe(main);
});

it.each(["codex", "kimi", "claude"] as const)("steers only plain text intended for this live %s turn and keeps staged changes for the queue", (agentId) => {
  const live = task({ agentId, status: "running", steerable: true });
  const draft = {
    agentId: live.agentId,
    modelId: live.modelId,
    permission: "workspace-write" as const,
    prompt: "再看一下测试",
    hasContext: false,
  };
  expect(steerTarget(live, draft)).toBe(live.id);
  expect(steerTarget(undefined, draft)).toBeUndefined();
  expect(steerTarget({ ...live, status: "waiting" }, draft)).toBeUndefined();
  expect(steerTarget({ ...live, steerable: false }, draft)).toBeUndefined();
  expect(steerTarget({ ...live, compact: true }, draft)).toBeUndefined();
  for (const change of [
    { agentId: agentId === "kimi" ? "codex" : "kimi" },
    { modelId: "other" },
    { permission: "read-only" },
    { fast: true },
    { effort: "high" },
    { prompt: " " },
    { prompt: "/guide 代码导读" },
    { hasContext: true },
  ] as const) {
    expect(steerTarget(live, { ...draft, ...change })).toBeUndefined();
  }
});

it("switching to kimi while codex runs keeps codex running and inherits nothing", () => {
  const snapshot: LocalSnapshot = {
    ...base,
    agents: base.agents.map((a) =>
      a.id === "kimi"
        ? {
            ...a,
            defaultModelId: "k2",
            models: [{ id: "k2", name: "K2", efforts: ["low"] }],
          }
        : a,
    ),
    agentChoices: [{ conversationId: "h", agentId: "kimi" }],
  };
  const selection = {
    ...restoreSelection(snapshot),
    agentId: "codex" as const,
    modelId: "gpt",
  };
  const r = resolveSelection(snapshot, selection);
  expect(r.agent?.id).toBe("kimi");
  expect(r.agentTurns).toEqual([]);
  expect(r.running?.id).toBe("c1");
  expect(r.unavailable).toBeUndefined();
  expect(r.models).toEqual(snapshot.agents[1].models);
  expect(r.model?.id).toBe("k2");
  expect(conversationPermissions(r.agentTurns, undefined).permission).toBe(
    "workspace-write",
  );
  // Project full access for codex never leaks to kimi after switching.
  expect(
    conversationPermissions(r.agentTurns, undefined, "kimi", "p", [
      { projectId: "p", agentId: "codex" },
    ]).permission,
  ).toBe("workspace-write");
  expect(effectiveOptions(r.model, r.agentTurns)).toEqual({});
});

it("kimi returns to its own model while another agent runs", () => {
  const snapshot: LocalSnapshot = {
    ...base,
    agents: base.agents.map((a) =>
      a.id === "kimi"
        ? {
            ...a,
            defaultModelId: "k2",
            models: [
              { id: "k2", name: "K2" },
              { id: "k3", name: "K3" },
            ],
          }
        : a,
    ),
    tasks: [
      ...base.tasks,
      task({ id: "k1", agentId: "kimi", modelId: "k2", status: "completed" }),
      task({ id: "k2", agentId: "kimi", modelId: "k3", status: "cancelled" }),
    ],
  };
  const r = resolveSelection(snapshot, {
    ...restoreSelection(snapshot),
    agentId: "kimi",
  });
  expect(r.running?.agentId).toBe("codex");
  expect(r.model?.id).toBe("k2");
  expect(r.unavailable).toBeUndefined();
  expect(conversationPermissions(r.agentTurns, undefined).permission).toBe(
    "workspace-write",
  );
  expect(effectiveOptions(r.model, r.agentTurns)).toEqual({});
});

it("best-local conversations stay read-only regardless of selection", () => {
  const snapshot: LocalSnapshot = {
    ...base,
    tasks: [task({ agentId: "best-local", permission: "full-access" })],
  };
  const r = resolveSelection(snapshot, {
    ...restoreSelection(snapshot),
    agentId: "codex",
  });
  expect(r.retired).toBe(true);
  expect(r.historyOnly).toBe(true);
  expect(r.agent).toBeUndefined();
  expect(r.unavailable).toContain("已下线");
  expect(
    conversationPermissions([task({ permission: "full-access" })], undefined)
      .permission,
  ).toBe("workspace-write");
  // Project full access is explicit and scoped to project + current agent,
  // and survives switching back and forth between agents.
  const projectFullAccess = [{ projectId: "p", agentId: "codex" as const }];
  const granted = conversationPermissions(
    [task({ permission: "full-access" })],
    [],
    "codex",
    "p",
    projectFullAccess,
  );
  expect(granted.permission).toBe("full-access");
  expect(granted.grant).toBeUndefined();
  // Switching project revokes the grant.
  expect(
    conversationPermissions([], [], "codex", "other", projectFullAccess)
      .permission,
  ).toBe("workspace-write");
  // Switching agent revokes the grant.
  expect(
    conversationPermissions([], [], "kimi", "p", projectFullAccess).permission,
  ).toBe("workspace-write");
  // Side chats inherit the same project grant.
  expect(
    conversationPermissions(
      [task({ conversationId: "side", permission: "read-only" })],
      [],
      "codex",
      "p",
      projectFullAccess,
    ).permission,
  ).toBe("full-access");
});

it("an unavailable agent never auto-sends to another agent", () => {
  const snapshot: LocalSnapshot = {
    ...base,
    agents: base.agents.map((a) =>
      a.id === "kimi" ? { ...a, available: false, reason: "kimi offline" } : a,
    ),
    agentChoices: [{ conversationId: "h", agentId: "kimi" }],
  };
  const r = resolveSelection(snapshot, {
    ...restoreSelection(snapshot),
    agentId: "kimi",
  });
  expect(r.agent?.id).toBe("kimi");
  expect(r.historyOnly).toBe(false);
  expect(r.unavailable).toBe("kimi offline");
});

it("options stay bound to the chosen model after fast switching", () => {
  const k2 = { id: "k2", name: "K2", efforts: ["low"], supportsFast: true };
  const k3 = { id: "k3", name: "K3", efforts: ["high"] };
  const turns = [
    task({ agentId: "kimi", modelId: "k2", effort: "low", fast: true }),
  ];
  expect(effectiveOptions(k3, turns, { effort: "low" })).toEqual({});
  expect(effectiveOptions(k2, turns, { effort: "low", fast: true })).toEqual({
    effort: "low",
    fast: true,
  });
  expect(effectiveOptions(k2, turns, {})).toEqual({});
  expect(effectiveOptions(k2, turns)).toEqual({ effort: "low", fast: true });
});
