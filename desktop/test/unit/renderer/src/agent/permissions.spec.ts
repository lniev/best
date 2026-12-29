import { expect, it } from "vitest";
import type { LocalTask } from "@best/desktop-sdk";
import {
  conversationPermissions,
  effectivePermission,
  projectPermissionBusy,
  projectPermissionsFor,
  startPermission,
  type PermissionGrant,
} from "../../../../../src/renderer/src/agent/permissions";

const turn: LocalTask = {
  projectId: "project",
  conversationId: "conversation",
  id: "turn",
  agentId: "kimi",
  modelId: "default",
  status: "completed",
  createdAt: 1,
  prompt: "review",
  permission: "full-access",
  events: [],
  changes: [],
};
const grant: PermissionGrant = {
  projectId: turn.projectId,
  conversationId: turn.conversationId,
  agentId: turn.agentId,
  fullAccess: true,
  tools: ["执行命令"],
};

it("never grants full access from a saved turn, rejection, new draft or permission for another scope", () => {
  for (const grants of [
    undefined,
    [],
    [{ ...grant, projectId: "other" }],
    [{ ...grant, conversationId: "side" }],
    [{ ...grant, agentId: "codex" as const }],
  ]) {
    expect(
      conversationPermissions([turn], grants, "kimi", "project"),
    ).toEqual({
      permission: "workspace-write",
      grant: undefined,
    });
  }
  expect(
    conversationPermissions(
      [{ ...turn, status: "cancelled" }],
      [grant],
      "kimi",
      "project",
    ).permission,
  ).toBe("workspace-write");
  expect(
    conversationPermissions([], [grant], "kimi", "project").permission,
  ).toBe("workspace-write");
  // Legacy calls without project/agent scope never recover full access.
  expect(conversationPermissions([turn], [grant]).permission).toBe(
    "workspace-write",
  );
  // Old turns from another project don't mix in history or grants.
  expect(
    conversationPermissions([turn], [grant], "kimi", "other"),
  ).toEqual({ permission: "workspace-write", grant: undefined });
  // A full-only legacy grant without tools is not displayed as a session grant.
  expect(
    conversationPermissions(
      [turn],
      [{ ...grant, tools: [] }],
      "kimi",
      "project",
      [{ projectId: "project", agentId: "kimi" as const }],
    ),
  ).toEqual({ permission: "full-access", grant: undefined });
});

it("keeps project full access over drafts and sends only non-full modes", () => {
  expect(effectivePermission("full-access", "read-only")).toBe("full-access");
  expect(effectivePermission("read-only", "workspace-write")).toBe(
    "workspace-write",
  );
  expect(effectivePermission("read-only", "full-access")).toBe("read-only");
  expect(effectivePermission("workspace-write")).toBe("workspace-write");
  expect(startPermission("full-access")).toEqual({});
  expect(startPermission("read-only")).toEqual({ permission: "read-only" });
});

it("reflects the next chat mode independently of narrower tool grants and compactions", () => {
  const projectFullAccess = [{ projectId: "project", agentId: "kimi" as const }];
  expect(
    conversationPermissions([turn], [grant], "kimi", "project", projectFullAccess),
  ).toEqual({
    permission: "full-access",
    grant,
  });
  const toolsOnly = { ...grant, fullAccess: false };
  expect(
    conversationPermissions(
      [turn],
      [toolsOnly],
      "kimi",
      "project",
      projectFullAccess,
    ),
  ).toEqual({
    permission: "full-access",
    grant: toolsOnly,
  });
  // Session grant.fullAccess is never used to decide the mode.
  expect(
    conversationPermissions(
      [{ ...turn, permission: "read-only" }],
      [grant],
      "kimi",
      "project",
      undefined,
    ).permission,
  ).toBe("read-only");
  const queued = {
    ...turn,
    permission: "read-only",
    status: "queued",
  } as const;
  expect(
    conversationPermissions(
      [turn, queued],
      [grant],
      "kimi",
      "project",
    ).permission,
  ).toBe("read-only");
  expect(
    conversationPermissions(
      [queued, { ...turn, compact: true }],
      [],
      "kimi",
      "project",
    ).permission,
  ).toBe("read-only");
});

it("honors explicit project full access for blank drafts and new sessions, including side chats", () => {
  const projectFullAccess = [
    { projectId: "project", agentId: "kimi" as const },
    { projectId: "other", agentId: "codex" as const },
  ];
  // Blank draft (no turns yet).
  expect(
    conversationPermissions(
      [],
      undefined,
      "kimi",
      "project",
      projectFullAccess,
    ),
  ).toEqual({ permission: "full-access", grant: undefined });
  // New conversation in a side chat inherits the project grant for this agent.
  expect(
    conversationPermissions(
      [],
      [],
      "kimi",
      "project",
      projectFullAccess,
    ).permission,
  ).toBe("full-access");
  // Eligible explicit grant overrides a different historical mode.
  expect(
    conversationPermissions(
      [{ ...turn, permission: "read-only", conversationId: "side" }],
      [],
      "kimi",
      "project",
      projectFullAccess,
    ).permission,
  ).toBe("full-access");
  // Requires matching both project and current agent.
  expect(
    conversationPermissions([], [], "codex", "project", projectFullAccess)
      .permission,
  ).toBe("workspace-write");
  expect(
    conversationPermissions([], [], "kimi", "other", projectFullAccess)
      .permission,
  ).toBe("workspace-write");
  expect(
    conversationPermissions([], [], undefined, "project", projectFullAccess)
      .permission,
  ).toBe("workspace-write");
  expect(
    conversationPermissions([], [], "kimi", undefined, projectFullAccess)
      .permission,
  ).toBe("workspace-write");
  // Revoke restores the previous non-full mode.
  expect(
    conversationPermissions(
      [{ ...turn, permission: "read-only" }],
      [],
      "kimi",
      "project",
      [{ projectId: "project", agentId: "codex" as const }],
    ).permission,
  ).toBe("read-only");
});

it("matches the requested current agent in mixed-agent conversations", () => {
  const codexTurn = { ...turn, id: "codex-turn", agentId: "codex" as const };
  const codexGrant = { ...grant, agentId: "codex" as const };
  // A full-access grant for the selected agent never leaks to another agent.
  expect(conversationPermissions([codexTurn], [codexGrant], "kimi")).toEqual({
    permission: "workspace-write",
    grant: undefined,
  });
  // History from another agent without project authorization falls back to workspace-write.
  expect(
    conversationPermissions(
      [{ ...turn, permission: "read-only" }, codexTurn],
      [grant, codexGrant],
      "codex",
    ).permission,
  ).toBe("workspace-write");
  // The latest non-compact turn of the selected agent decides the mode/grant.
  const codexFull = [{ projectId: "project", agentId: "codex" as const }];
  expect(
    conversationPermissions(
      [turn, codexTurn],
      [grant, codexGrant],
      "codex",
      "project",
      codexFull,
    ),
  ).toEqual({ permission: "full-access", grant: codexGrant });
  expect(
    conversationPermissions(
      [turn, codexTurn, { ...codexTurn, id: "c2", compact: true }],
      [grant, codexGrant],
      "codex",
      "project",
      codexFull,
    ).permission,
  ).toBe("full-access");
  // A kimi-selected conversation never receives codex's grant.
  expect(
    conversationPermissions([codexTurn], [codexGrant], "kimi").grant,
  ).toBeUndefined();
  // Codex's project full access never leaks to kimi.
  expect(
    conversationPermissions(
      [turn],
      [grant],
      "kimi",
      "project",
      codexFull,
    ).permission,
  ).toBe("workspace-write");
});

it("filters remembered project tools by project and current agent only", () => {
  const permissions = [
    { id: "a", projectId: "project", agentId: "kimi" as const, label: "执行命令" },
    { id: "b", projectId: "other", agentId: "kimi" as const, label: "写入文件" },
    { id: "c", projectId: "project", agentId: "codex" as const, label: "编辑" },
  ];
  expect(projectPermissionsFor(permissions, "project", "kimi")).toEqual([
    permissions[0],
  ]);
  expect(projectPermissionsFor(permissions, "project", "codex")).toEqual([
    permissions[2],
  ]);
  // New sessions with no history still show remembered tools.
  expect(projectPermissionsFor(permissions, "project", "claude")).toEqual([]);
  expect(projectPermissionsFor(undefined, "project", "kimi")).toEqual([]);
  expect(projectPermissionsFor(permissions, "project", undefined)).toEqual([]);
});

it("treats any active task in the project as busy for project permission revoke", () => {
  const statuses: LocalTask["status"][] = [
    "queued",
    "scheduled",
    "running",
    "waiting",
  ];
  for (const status of statuses) {
    expect(
      projectPermissionBusy(
        [{ ...turn, id: "other-session", conversationId: "other", status }],
        "project",
      ),
    ).toBe(true);
    expect(
      projectPermissionBusy(
        [{ ...turn, projectId: "other", status }],
        "project",
      ),
    ).toBe(false);
  }
  expect(projectPermissionBusy([turn], "project")).toBe(false);
});
