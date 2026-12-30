import {
  createAuthClient,
  SessionError,
  type AuthClient,
} from "@best/auth-client";
import { QueryClient } from "@tanstack/react-query";

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 60_000,
        // Never re-run a cancelled or failed session request as a new user.
        retry: (count, error) =>
          typeof window !== "undefined" &&
          !(error instanceof SessionError) &&
          error?.name !== "AbortError" &&
          !(
            error instanceof Error &&
            "status" in error &&
            error.status === 401
          ) &&
          count < 3,
      },
    },
  });
}

export type WorkspaceClients = { query: QueryClient; auth: AuthClient };

export function createWorkspaceClients(options?: { startAnonymous?: boolean }): WorkspaceClients {
  const query = createQueryClient();
  const auth = createAuthClient({
    app: "web",
    startAnonymous: options?.startAnonymous,
    onSessionChange: () => query.clear(),
  });
  return { query, auth };
}
