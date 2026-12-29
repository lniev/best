import { useEffect, useState } from "react";
import { getLocalAgent } from "@best/desktop-sdk";
import { ChatScreen, type LocalMcpBridge } from "@best/workspace";
import type { WorkspaceClients } from "@best/workspace/clients";
import { LoginScreen } from "@best/workspace/login";
import {
  WorkspaceProvider,
  type LocalAgentPanelProps,
  type LocalViewPreference,
} from "@best/workspace/session";
import { LocalAgentPanel } from "./agent/panel";
import { desktopPluginHost } from "./plugin-host";
import { BackendPlugins } from "./backend-plugins/panel";
import { createRouter, getSearch, readRoute } from "./router";

// Electron partitions storage by backend. Keep only this display preference
// here; conversation and project selection live in Main's account database.
const localView: LocalViewPreference = {
  read(userId) {
    try {
      return localStorage.getItem("best.local-view." + userId) === "1";
    } catch {
      return false;
    }
  },
  save(userId, local) {
    try {
      const key = "best.local-view." + userId;
      if (local) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch {
      // Storage may be disabled without preventing navigation.
    }
  },
};

const extensionSlots = {
  directory: (
    <div key="local-directory" data-best-local="directory">
      本机管理暂不可用，请检查桌面端配置。
    </div>
  ),
  tasks: (
    <div key="local-tasks" data-best-local="tasks">
      本机任务暂不可用，请检查桌面端配置。
    </div>
  ),
};

export function DesktopScreen({
  clients,
  localMcp,
}: {
  clients: WorkspaceClients;
  localMcp?: LocalMcpBridge;
}) {
  const [hash, setHash] = useState(() => window.location.hash);
  const [router] = useState(() => createRouter(setHash));
  const [slots] = useState(() => {
    const agent = getLocalAgent();
    const plugins =
      window.location.origin === "https://best.invalid"
        ? extensionSlots
        : undefined;
    return agent
      ? {
          ...plugins,
          localView,
          backendPlugins: agent.backends
            ? (userId: number) => (
                <BackendPlugins
                  key={userId}
                  userId={userId}
                  bridge={agent.backends!}
                />
              )
            : undefined,
          localSkills: agent.skills,
          localAgent: (props: LocalAgentPanelProps) => (
            <LocalAgentPanel {...props} bridge={agent} />
          ),
        }
      : plugins;
  });

  useEffect(() => {
    const update = () => setHash(window.location.hash);
    window.addEventListener("hashchange", update);
    window.addEventListener("popstate", update);
    update();
    return () => {
      window.removeEventListener("hashchange", update);
      window.removeEventListener("popstate", update);
    };
  }, []);

  const route = readRoute(hash);
  return (
    <WorkspaceProvider
      clients={clients}
      extensionSlots={route.login ? undefined : slots}
    >
      {route.login ? (
        <LoginScreen router={router} getSearch={getSearch} fallback="/chat" />
      ) : (
        <ChatScreen
          router={router}
          id={route.id}
          enableMcp
          pluginHost={desktopPluginHost}
          localMcp={localMcp}
        />
      )}
    </WorkspaceProvider>
  );
}
