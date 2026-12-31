import type { PermissionGrant, ProjectPermission } from "./permissions";
export { PermissionMenu } from "@best/workspace/permission-menu";

export type SessionPermissions = {
  grant?: PermissionGrant;
  busy: boolean;
  clear(): void;
  projectPermissions?: readonly ProjectPermission[];
  projectBusy?: boolean;
  forget?(id: string): void;
};
