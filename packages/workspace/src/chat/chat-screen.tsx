"use client";

import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Button } from "@best/ui/button";
import { FeedbackState } from "../_components/feedback";
import { useSession } from "../session";
import { useWorkspaceMcp } from "../_hooks/use-workspace-mcp";
import type { PluginHost } from "../_lib/plugin-host";
import type { LocalMcpBridge } from "../_lib/mcp-api";
import { conversationRoute, loginPath, type WorkspaceRouter } from "../routes";
import { createWorkspaceApi, WorkspaceApiContext } from "../api";
import { Workspace } from "../_components/workspace";

export function ChatScreen({
  router,
  id,
  enableMcp,
  localMcp,
  pluginHost,
}: {
  router: WorkspaceRouter;
  id?: string | string[];
  enableMcp?: boolean;
  pluginHost?: PluginHost;
  localMcp?: LocalMcpBridge;
}) {
  const { session, auth } = useSession();
  const routeId = conversationRoute(id);
  const target = loginPath(routeId);
  const services = useMemo(
    () => (auth ? createWorkspaceApi(auth) : null),
    [auth],
  );
  const bindings = useWorkspaceMcp(
    enableMcp ? services : null,
    localMcp,
    pluginHost?.clearMcpAppData,
  );
  const [visit, setVisit] = useState(0);

  // A fresh login can have the same numeric account ID.
  const [login, setLogin] = useState(session);
  if (login !== session) {
    setLogin(session);
    setVisit(visit + 1);
  }

  // Cache Components can hide a workspace while the user signs out elsewhere.
  useLayoutEffect(() => () => setVisit((value) => value + 1), []);

  useEffect(() => {
    if (session.status === "anonymous") {
      router.replace(target);
    }
  }, [router, session.status, target]);

  if (session.status === "error") {
    return (
      <FeedbackState tone="error" className="m-auto" title="暂时无法恢复登录状态"
        description="请检查网络和服务连接，然后重试。"
        actions={<Button type="button" variant="outline" onClick={() => auth?.restore()}>重试</Button>} />
    );
  }
  if (!services || session.status !== "authenticated") {
    return (
      <FeedbackState tone="loading" className="m-auto"
        title={session.status === "anonymous" ? "正在前往登录页…" : "正在恢复登录状态…"} />
    );
  }

  return (
    <WorkspaceApiContext.Provider value={services}>
      <Workspace
        key={`${session.user.id}:${visit}`}
        user={session.user}
        pluginHost={pluginHost}
        routeId={routeId}
        router={router}
        mcp={bindings?.mcp}
        mcpManagement={bindings?.management}
      />
    </WorkspaceApiContext.Provider>
  );
}
