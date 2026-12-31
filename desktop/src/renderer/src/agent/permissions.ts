import type { LocalSnapshot, LocalTask } from "@best/desktop-sdk";
import type { Permission } from "@best/workspace/permission-options";
export { modes, permissionDescription, permissionLabels, type Permission } from "@best/workspace/permission-options";

export type PermissionGrant = NonNullable<
  LocalSnapshot["permissionGrants"]
>[number];
export type ProjectPermission = NonNullable<
  LocalSnapshot["projectPermissions"]
>[number];
export type ProjectFullAccess = NonNullable<
  LocalSnapshot["projectFullAccess"]
>[number];

export function projectFullAccessFor(
  grants: LocalSnapshot["projectFullAccess"],
  projectId: string | undefined,
  agentId: LocalTask["agentId"] | undefined,
): ProjectFullAccess | undefined {
  if (!projectId || !agentId) return undefined;
  return (grants ?? []).find(
    (item) => item.projectId === projectId && item.agentId === agentId,
  );
}

export function projectPermissionBusy(
  tasks: readonly LocalTask[],
  projectId: string,
) {
  return tasks.some(
    (t) =>
      t.projectId === projectId &&
      ["queued", "scheduled", "running", "waiting"].includes(t.status),
  );
}

export function projectPermissionsFor(
  permissions: LocalSnapshot["projectPermissions"],
  projectId: string,
  agentId: LocalTask["agentId"] | undefined,
): ProjectPermission[] {
  if (!projectId || !agentId) return [];
  return (permissions ?? []).filter(
    (item) => item.projectId === projectId && item.agentId === agentId,
  );
}

export function effectivePermission(
  permission: Permission,
  draft?: Permission,
): Permission {
  if (permission === "full-access") return permission;
  if (draft && draft !== "full-access") return draft;
  return permission;
}

export function startPermission(permission: Permission): {
  permission?: Permission;
} {
  return permission === "full-access" ? {} : { permission };
}

// A saved task describes what was requested then, not an authorization now.
export function conversationPermissions(
  turns: readonly LocalTask[],
  grants: LocalSnapshot["permissionGrants"],
  agentId?: LocalTask["agentId"],
  projectId?: string,
  projectFullAccess?: LocalSnapshot["projectFullAccess"],
): { permission: Permission; grant?: PermissionGrant } {
  const scope = turns.filter(
    (task) =>
      (!agentId || task.agentId === agentId) &&
      (!projectId || task.projectId === projectId),
  );
  const prior = scope.findLast((task) => !task.compact);
  const anchor = prior ?? scope[0];
  const grant = anchor
    ? grants?.find(
        (item) =>
          item.projectId === anchor.projectId &&
          item.conversationId === anchor.conversationId &&
          item.agentId === anchor.agentId &&
          item.tools.length > 0,
      )
    : undefined;
  if (projectFullAccessFor(projectFullAccess, projectId, agentId))
    return { permission: "full-access", grant };
  return {
    permission: prior?.permission === "read-only" ? "read-only" : "workspace-write",
    grant,
  };
}
