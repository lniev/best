import { useLayoutEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AuthClient } from "@best/auth-client";
import type { GeneratedApi } from "../api";
import type { PluginHost } from "../_lib/plugin-host";
import type { McpManagement } from "../_components/mcp/mcp-management";
import type { ChatMcpApi } from "../chat/_lib/chat-mcp";
import { createMcpApi, type LocalMcpBridge } from "../_lib/mcp-api";

type Services = { api: GeneratedApi; auth: AuthClient };
type Bindings = {
  services: Services;
  local?: LocalMcpBridge;
  mcp: ChatMcpApi;
  management: McpManagement;
};

export function useWorkspaceMcp(
  services: Services | null,
  local?: LocalMcpBridge,
  clearWebApp?: PluginHost["clearMcpAppData"],
) {
  const [bindings, setBindings] = useState<Bindings>();
  const query = useQueryClient();
  const session = services?.auth.getSnapshot();
  useLayoutEffect(() => {
    if (
      !services ||
      session?.status !== "authenticated" ||
      services.auth.getSnapshot() !== session
    )
      return;
    const userId = session.user.id;
    const login = new AbortController();
    let directory = new AbortController();
    // A message can only withdraw access. It carries no identity or payload.
    const channel =
      typeof BroadcastChannel === "function"
        ? new BroadcastChannel("best:mcp:invalidate")
        : undefined;
    const { management, chat } = createMcpApi(
      services.api,
      login.signal,
      () => {
        refresh();
        channel?.postMessage(null);
      },
      local,
    );
    if (!local?.discovered && clearWebApp) {
      management.clearWebAppData = () => {
        if (
          login.signal.aborted ||
          services.auth.getSnapshot() !== session ||
          services.auth.getSnapshot().status !== "authenticated"
        )
          throw new Error("登录状态已失效");
        clearWebApp(userId);
      };
    }
    function refresh() {
      if (login.signal.aborted || !services) return;
      directory.abort();
      // Drop old answers and search hits before reading the new ACL. Never
      // use a locally maintained tool list to decide which replies are safe.
      void query.resetQueries({ queryKey: ["chat", userId, "messages"] });
      void query.resetQueries({ queryKey: ["chat", userId, "conversations"] });
      void query.invalidateQueries({
        queryKey: ["skills", String(userId), "tools"],
      });
      directory = new AbortController();
      setBindings({ services, local, management, mcp: chat(directory.signal) });
    }
    const detach = services.auth.subscribe(() => {
      if (services.auth.getSnapshot() !== session) login.abort();
    });
    channel?.addEventListener("message", refresh);
    // A hidden page or Strict Mode remount can dispose the subscription
    // in this same commit. Only publish the surviving login.
    queueMicrotask(() => {
      if (!login.signal.aborted)
        setBindings({
          services,
          local,
          management,
          mcp: chat(directory.signal),
        });
    });
    return () => {
      detach();
      channel?.close();
      login.abort();
    };
  }, [services, session, local, query, clearWebApp]);

  return services &&
    bindings?.services === services &&
    bindings.local === local &&
    !bindings.mcp.signal.aborted
    ? bindings
    : undefined;
}
