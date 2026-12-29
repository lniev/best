import { createContext, useContext } from "react";
import { createApiClient } from "@best/api-client";
import { createGeneratedApi } from "@best/api-client/generated";
import type { AuthClient } from "@best/auth-client";
import { withPluginResponses } from "./_lib/plugin-response";

export type GeneratedApi = ReturnType<typeof createGeneratedApi>;

export function createWorkspaceApi(auth: AuthClient) {
  const { apiFetch, raw } = createApiClient({ auth });
  const api = createGeneratedApi({
    apiFetch: withPluginResponses(apiFetch, auth),
  });
  return {
    auth,
    api: Object.assign(api, { getSnapshot: () => auth.getSnapshot() }),
    raw,
  };
}

export const WorkspaceApiContext = createContext<ReturnType<
  typeof createWorkspaceApi
> | null>(null);

export function useWorkspaceApi() {
  const value = useContext(WorkspaceApiContext);
  if (!value) throw new Error("工作台缺少已登录的 API 客户端");
  return value;
}
