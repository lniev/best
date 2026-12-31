import { isValidElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { LocalAgentBridge, LocalSnapshot } from "@best/desktop-sdk";
import { WorkspaceProvider, type AgentChatSlots } from "@best/workspace/session";
import { LOCAL_PROFILE_ID } from "../../../../../src/shared/local-profile";
import { AgentWorkspace } from "../../../../../src/renderer/src/agent/panel";
import { AgentPicker } from "../../../../../src/renderer/src/agent/agent-picker";
import { ModelCatalog } from "../../../../../src/renderer/src/agent/chat-model-picker";
import { refreshingLabels } from "../../../../../src/renderer/src/agent/model-labels";
import { createSidebarSource } from "../../../../../src/renderer/src/agent/sidebar-source";
import { SideChat } from "../../../../../src/renderer/src/workbench/side-chat";

function localWorkspace(
  authorized = true,
  managing = false,
  overrides?: Partial<LocalSnapshot>,
  { previous, cloudBusy }: { previous?: LocalSnapshot["agents"]; cloudBusy?: boolean } = {},
) {
  const local = cloudBusy === undefined;
  const project = {
    id: "project", name: "Atlas", kind: "folder", favorite: false,
    lastOpenedAt: 0, authorized,
  } as const;
  const snapshot: LocalSnapshot = {
    userId: LOCAL_PROFILE_ID,
    revision: 1,
    defaultAgentId: "cloud",
    projects: [project],
    tasks: [],
    agents: [{
      id: "codex", name: "Codex", available: true, enabled: true,
      resume: true, models: [{ id: "default", name: "默认" }],
    }],
    ...overrides,
  };
  const requestLogin = vi.fn();
  const send = vi.fn(async () => undefined);
  const cloudAction = vi.fn();
  const sidebar = createSidebarSource();
  sidebar.update(snapshot);
  const labels = refreshingLabels(previous && { ...snapshot, agents: previous }, snapshot);
  let frame: AgentChatSlots | undefined;
  const html = renderToStaticMarkup(
    <WorkspaceProvider extensionSlots={{ requestLogin }}>
      <ModelCatalog.Provider value={{ snapshot, send, reads: undefined, listing: false, labels }}>
        <AgentWorkspace
          bridge={{} as LocalAgentBridge}
          userId={LOCAL_PROFILE_ID}
          requestLogin={local ? requestLogin : undefined}
          active local={local} managing={managing} cloudBusy={!!cloudBusy}
          checkingModels={false} reloadModels={cloudAction}
          snapshot={snapshot} sending={false} send={send} git={vi.fn()}
          sidebarSource={sidebar} terminalLive={vi.fn()} issue={null}
          cloud={{
            current: null, history: [], draftSlot: "new", title: null,
            select: cloudAction, setProjectFiles: cloudAction,
          }}
          onApprovalChange={vi.fn()} openChat={cloudAction}
          openManager={vi.fn()} newCloudChat={cloudAction}
          render={(slots) => {
            frame = slots;
            return <>{slots?.picker}{managing ? slots?.manager : slots?.thread}</>;
          }}
        />
        {!managing && <SideChat
          active project={project} snapshot={snapshot} disabled={false}
          initialConversationId={snapshot.activeConversationId}
          send={send} onPreview={vi.fn()} onTitle={vi.fn()} onQuote={vi.fn()}
        />}
      </ModelCatalog.Provider>
    </WorkspaceProvider>,
  );
  expect(frame).toBeDefined();
  expect(requestLogin).not.toHaveBeenCalled();
  expect(cloudAction).not.toHaveBeenCalled();
  return { html, frame: frame!, requestLogin, cloudAction, send };
}

it("renders primary and side local composers without cloud API context or cloud project access", () => {
  const { html, frame, requestLogin, cloudAction, send } = localWorkspace();
  expect(html).toContain("本机 Agent 会话");
  expect(html).toContain("侧边聊天 Agent");
  expect(html).toContain("Codex");
  expect(html.match(/<textarea\b/g)).toHaveLength(2);
  expect(frame.resourceProjects).toBeUndefined();
  const picker = frame.picker;
  if (!isValidElement<ComponentProps<typeof AgentPicker>>(picker)) throw new Error("missing picker");
  picker.props.start("cloud", "project");
  expect(requestLogin).toHaveBeenCalledOnce();
  expect(cloudAction).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("starts a draft with the displayed Agent and project without changing the provider", () => {
  const { frame, send } = localWorkspace();
  expect(frame.newLabel).toBe("使用 Codex 新建对话");
  frame.onNew();
  expect(send).toHaveBeenCalledExactlyOnceWith({ op: "select", agentId: "codex", projectId: "project" });

  const ungrouped = localWorkspace(true, false, { projects: [] });
  ungrouped.frame.onNew();
  expect(ungrouped.send).toHaveBeenCalledExactlyOnceWith({ op: "newProjectless" });
});

it("offers the picker for inaccessible projects, missing agents and a busy cloud chat", () => {
  for (const { frame, send, cloudAction } of [
    localWorkspace(false),
    localWorkspace(true, false, { agents: [] }),
    localWorkspace(true, false, {}, { cloudBusy: true }),
  ]) {
    expect(frame.newLabel).toBe("选择 Agent 新建对话");
    expect(frame.newDisabled).toBe(false);
    const picker = frame.picker;
    if (!isValidElement<ComponentProps<typeof AgentPicker>>(picker)) throw new Error("missing picker");
    const { ref } = picker.props;
    if (!ref || typeof ref === "function") throw new Error("missing picker ref");
    const open = vi.fn();
    ref.current = { open };
    frame.onNew();
    expect(open).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(cloudAction).not.toHaveBeenCalled();
  }
  const cloud = localWorkspace(true, false, {}, { cloudBusy: false });
  expect(cloud.frame.newLabel).toBe("使用 Everon Cloud 新建对话");
  cloud.frame.onNew();
  expect(cloud.cloudAction).toHaveBeenCalledExactlyOnceWith(expect.any(String));
  expect(cloud.send).not.toHaveBeenCalled();
});

it("keeps both Kimi pickers and task headings stable until the replacement catalog confirms removal", () => {
  const snapshot: Partial<LocalSnapshot> = {
    activeProjectId: "project",
    activeConversationId: "thread",
    tasks: [{
      id: "task", agentId: "kimi", projectId: "project", conversationId: "thread",
      modelId: "k3-flash", createdAt: 1, status: "running",
      prompt: "检查变更", changes: [], events: [],
    }],
  };
  const kimi = {
    id: "kimi", name: "Kimi Code", available: true, enabled: true, resume: true,
    models: [{ id: "default", name: "默认" }],
  } as const;
  const previous = [{
    ...kimi, modelsLoaded: true,
    models: [...kimi.models, { id: "k3-flash", name: "K3.2 Flash" }],
  }];
  const checking = localWorkspace(true, false, {
    ...snapshot,
    agents: [{ ...kimi, models: [...kimi.models], modelsLoaded: false, modelsRefreshing: true }],
  }, { previous });
  expect(checking.html.match(/<textarea\b/g)).toHaveLength(2);
  expect(checking.html).not.toMatch(/模型不可用|请选择可用模型|当前会话只读|正在核验|k3-flash|<textarea[^>]*readonly/i);
  expect(checking.html.match(/<bdi>K3\.2 Flash<\/bdi>/g)).toHaveLength(2);
  expect(checking.html).toContain('aria-label="选择模型 · K3.2 Flash"');
  expect(checking.html).toMatch(/aria-label="侧边聊天模型"[^>]*title="K3\.2 Flash"/);
  expect(checking.html.match(/>K3\.2 Flash<\//g)).toHaveLength(4);
  expect(checking.send).not.toHaveBeenCalled();

  const removed = localWorkspace(true, false, {
    ...snapshot,
    agents: [{ ...kimi, models: [...kimi.models], modelsLoaded: true }],
  }, { previous });
  expect(removed.html.match(/原模型不可用，请选择其他可用模型。/g)).toHaveLength(2);
  expect(removed.html).not.toContain("K3.2 Flash");
});

it("preserves local authorization requirements and keeps account-free Agent management usable", () => {
  expect(localWorkspace(false).html).toContain("请重新选择原文件夹");
  const { html } = localWorkspace(true, true);
  expect(html).toContain("默认 Agent");
  expect(html).toContain("Codex 启用状态");
  expect(html).toMatch(/<option[^>]*value="codex"[^>]*selected/);
  expect(html).not.toMatch(/<option[^>]*value="cloud"[^>]*selected/);
});

it("offers login for device control without mounting any device or permission actions", () => {
  const { frame, requestLogin } = localWorkspace();
  const html = renderToStaticMarkup(
    <WorkspaceProvider extensionSlots={{ requestLogin }}>
      {frame.computerSettings}
    </WorkspaceProvider>,
  );
  expect(html).toContain("登录 Everon");
  expect(html).not.toMatch(/刷新电脑操作状态|正在读取|启用电脑操作|role="switch"/);
  expect(requestLogin).not.toHaveBeenCalled();
});
