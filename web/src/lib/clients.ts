import {
  createWorkspaceClients,
  type WorkspaceClients,
} from "@best/workspace/clients";

export { createQueryClient } from "@best/workspace/clients";

let clients: WorkspaceClients | undefined;

export function getBrowserClients() {
  if (typeof window === "undefined") return;
  return (clients ??= createWorkspaceClients());
}
