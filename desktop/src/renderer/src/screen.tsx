import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { getLocalAgent, type LocalAgentBridge } from "@best/desktop-sdk";
import { ChatScreen, LocalWorkspace, type LocalMcpBridge, type WorkspaceRouter } from "@best/workspace";
import type { WorkspaceClients } from "@best/workspace/clients";
import { LoginForm, LoginScreen } from "@best/workspace/login";
import { X } from "lucide-react";
import {
  WorkspaceProvider,
  type LocalAgentPanelProps,
  type LocalViewPreference,
} from "@best/workspace/session";
import { LocalAgentPanel } from "./agent/panel";
import { desktopPluginHost } from "./plugin-host";
import { BackendPlugins } from "./backend-plugins/panel";
import { createRouter, getSearch, readRoute } from "./router";
import { LOCAL_PROFILE_ID } from "../../shared/local-profile";
import styles from "./local-login.module.css";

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
  cloudConfigured = true,
}: {
  clients: WorkspaceClients;
  localMcp?: LocalMcpBridge;
  cloudConfigured?: boolean;
}) {
  const [hash, setHash] = useState(() => window.location.hash);
  const [router] = useState(() => createRouter(setHash));
  const [agent] = useState(getLocalAgent);
  const session = useSyncExternalStore(clients.auth.subscribe, clients.auth.getSnapshot);
  const [slots] = useState(() => {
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
  if (agent?.openLocal && (session.status === "anonymous" || session.status === "error")) {
    return (
      <DeviceScreen
        clients={clients}
        agent={agent}
        router={router}
        cloudConfigured={cloudConfigured}
        hash={hash}
      />
    );
  }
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

function DeviceScreen({
  agent, clients, router, cloudConfigured, hash,
}: {
  agent: LocalAgentBridge;
  clients: WorkspaceClients;
  router: WorkspaceRouter;
  cloudConfigured: boolean;
  hash: string;
}) {
  const [state, setState] = useState<"opening" | "ready" | "failed">("opening");
  const route = readRoute(hash);
  const loginRoute = route.login;
  const [login, showLogin] = useState<string | null>(loginRoute ? route.search : null);
  const requestLogin = useCallback(() => showLogin(""), []);
  const [slots] = useState(() => {
    const bridge: LocalAgentBridge = {
      ...agent, backends: undefined, computerUse: undefined, projectFiles: undefined,
    };
    return {
      requestLogin,
      localSkills: agent.skills,
      localAgent: (props: LocalAgentPanelProps) => <LocalAgentPanel {...props} bridge={bridge} />,
    };
  });
  // Old login links remain usable. Never carry a previous account's thread
  // ID across logout, or navigate away from a live project to show a dialog.
  if (loginRoute && login !== route.search) showLogin(route.search);
  useLayoutEffect(() => {
    router.replace("/chat");
  }, [hash, router]);

  useEffect(() => {
    if (state !== "opening" || loginRoute) return;
    let live = true;
    void agent.openLocal!().then(
      ok => { if (live) setState(ok ? "ready" : "failed"); },
      () => { if (live) setState("failed"); },
    );
    return () => { live = false; };
  }, [agent, state, loginRoute]);

  return (
    <WorkspaceProvider clients={clients} extensionSlots={slots}>
      {state === "ready" ? (
        <LocalWorkspace userId={LOCAL_PROFILE_ID} onLogin={requestLogin} />
      ) : (
        <div role="status" className={styles.status}>
          {state === "opening" ? "正在打开本机工作台…" : (
            <>
              暂时无法打开本机工作台
              <button onClick={() => setState("opening")}>重试</button>
              <button onClick={requestLogin}>登录 Best</button>
            </>
          )}
        </div>
      )}
      {login !== null && (
        <CloudLogin router={router} search={login} configured={cloudConfigured} close={() => showLogin(null)} />
      )}
    </WorkspaceProvider>
  );
}

function CloudLogin({ router, search, configured, close }: {
  router: WorkspaceRouter;
  search: string;
  configured: boolean;
  close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  function dismiss() {
    if (!dialog.current?.querySelector('form[aria-busy="true"]')) close();
  }
  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby="cloud-login-title"
      onKeyDown={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); dismiss(); }}
    >
      <button type="button" className={styles.close} aria-label="关闭登录" onClick={dismiss}>
        <X size={17} />
      </button>
      <h2 id="cloud-login-title">登录 Best</h2>
      <p>
        {configured
          ? "登录后可使用云端对话和个人技能。切换工作区会停止当前本机任务，本机记录将单独保留。"
          : "尚未配置 Best 服务地址。请设置 BEST_DESKTOP_API_ORIGIN 后重新打开应用，或继续使用本机 Agent。"}
      </p>
      {configured && <LoginForm router={router} getSearch={() => search} fallback="/chat" local />}
      <button type="button" className={styles.back} onClick={dismiss}>继续使用本机 Agent</button>
    </dialog>
  );
}
