import { useState, type ComponentProps } from "react";
import type {
  LocalAgentBridge,
  LocalSnapshot,
  LocalProject,
} from "@best/desktop-sdk";
import type { CodeGuidePosition, TerminalOwner } from "@best/contracts";
import { ReviewPanel, ReviewPreview, type ReviewTarget } from "../review";
import type { ReviewContext } from "../review/review";
import type { Editors } from "../editor";
import { TerminalPanel, type TerminalView } from "../terminal";
import { SideChat } from "./side-chat";
import { SidebarBrowser } from "./sidebar-browser";
import type { ReviewProps } from "./browser-review";
import { NewTool } from "./new-tool";
import { ChatLinks } from "./chat-links";
import { LocalInspector } from "./local-inspector";
import type { SummaryActions } from "./summary-view";
import { GuidePane } from "./guide-pane";
import { ComputerPane } from "../computer-use/surfaces";
import { cloudScope, type ToolTab, type ToolKind } from "./tool-groups";
import type { ChatTab, Cloud } from "./tabs";

export type ToolPatch = {
  title?: string;
  conversationId?: string;
  phase?: TerminalView["phase"];
  terminalId?: string;
  position?: CodeGuidePosition;
};
type Props = {
  tab: ToolTab;
  shown: boolean;
  live: boolean;
  primary: boolean;
  bridge: LocalAgentBridge;
  current: ChatTab;
  snapshot: LocalSnapshot;
  blocked: boolean;
  focused?: LocalProject;
  cloud: Cloud;
  models?: ComponentProps<typeof LocalInspector>["models"];
  agentName?: string;
  send: ComponentProps<typeof SideChat>["send"];
  reviewContext?: ReviewContext;
  editors: Editors;
  changeTab(key: string, id: string, patch: ToolPatch): void;
  showHome(): void;
  close(ids: string[]): void;
  textQuote(text: string): void;
  launch(
    kind: Exclude<ToolKind, "preview">,
    url?: string,
    replace?: string,
    privateMode?: boolean,
    owner?: TerminalOwner,
  ): void;
  open(target: ReviewTarget, replace?: string): void;
  onPopup?(pageId: string, privateMode?: boolean): void;
  onUrl?(pageId: string, url: string | undefined, privateMode: boolean): void;
  onReopen?(): void;
  onOpenConversation?(id: string): void;
  onOpenBrowserSettings?(): void;
  dockIntent?: ComponentProps<typeof SidebarBrowser>["dockIntent"];
  onDockIntentHandled?(): void;
  onOpenComputerSettings?(): void;
  onComputer?(): void;
  onCloudCreated?: ComponentProps<typeof SideChat>["onCloudCreated"];
  cloudProjects?: ReadonlyMap<string, string>;
  onFork?: ComponentProps<typeof SideChat>["onFork"];
  summaryActions?: SummaryActions;
  currentConversationId?: string;
  canOpenGuide: boolean;
  onGuideInput(
    projectId: string,
    conversationId: string | undefined,
    text: string,
    request: boolean,
  ): Promise<boolean>;
} & ReviewProps;
export function ToolPane({
  tab,
  shown,
  live,
  primary,
  bridge,
  current,
  snapshot,
  blocked,
  focused,
  cloud,
  models,
  agentName,
  send,
  reviewContext,
  editors,
  changeTab,
  showHome,
  close,
  textQuote,
  launch,
  open,
  onReview,
  reviewImages,
  onPopup,
  onReopen,
  onUrl,
  onOpenConversation,
  onOpenBrowserSettings,
  dockIntent,
  onDockIntentHandled,
  onOpenComputerSettings,
  onComputer,
  onCloudCreated,
  cloudProjects,
  onFork,
  summaryActions,
  currentConversationId,
  canOpenGuide,
  onGuideInput,
}: Props) {
  const [revision, refreshReview] = useState(0);
  const [visited, visit] = useState(shown);
  if (!visited && shown) visit(true);
  const selectedProject = tab.projectId
    ? snapshot.projects.find((p) => p.id === tab.projectId)
    : undefined;
  const host = tab.projectId ?? cloudScope;
  const chatAvailable = live && (focused?.id ?? cloudScope) === host &&
    (current.kind === "cloud" || current.projectId === tab.projectId);
  switch (tab.kind) {
    case "browser":
      return (
        <SidebarBrowser
          active={live}
          bridge={bridge}
          pageId={tab.id}
          initialUrl={tab.url}
          privateMode={tab.privateMode}
          restoreId={tab.restoreId}
          onNewPrivate={() => launch("browser", undefined, undefined, true)}
          onTitle={(title) => changeTab(host, tab.id, { title })}
          onShortcut={(key) => {
            if (live) {
              if (key === "new") showHome();
              else void close([tab.id]);
            }
          }}
          conversationId={
            current.kind === "local" ? current.conversationId : undefined
          }
          primary={primary}
          onQuote={
            chatAvailable && (current.kind === "local" || cloud.appendQuote)
              ? textQuote
              : undefined
          }
          onReview={
            chatAvailable && current.kind === "local" &&
            current.conversationId &&
            onReview
              ? (draft) => onReview(draft)
              : undefined
          }
          reviewImages={reviewImages}
          workspaceProjectId={tab.projectId}
          onPopup={
            onPopup ? (pageId) => onPopup(pageId, !!tab.privateMode) : undefined
          }
          onReopen={onReopen}
          onOpenBrowserSettings={onOpenBrowserSettings}
          dockIntent={chatAvailable && primary ? dockIntent : undefined}
          onDockIntentHandled={onDockIntentHandled}
          onAddress={
            onUrl ? (url) => onUrl(tab.id, url, !!tab.privateMode) : undefined
          }
        />
      );
    case "side":
      return (
        selectedProject && (
          <ChatLinks
            project={selectedProject}
            bridge={bridge}
            active={live}
            blocked={blocked}
            version={reviewContext?.fileVersion}
            onPreview={open}
            onWeb={(url) => void launch("browser", url)}
          >
            <SideChat
              project={selectedProject}
              active={live}
              snapshot={snapshot}
              disabled={blocked}
              send={send}
              draftId={tab.id}
              initialConversationId={tab.conversationId}
              onPreview={(target) => open(target)}
              onNewTerminal={(owner) =>
                launch("terminal", undefined, undefined, undefined, owner)
              }
              defaultAgentId={
                current.kind === "local" && current.agentId !== "best-local"
                  ? current.agentId
                  : undefined
              }
              onTitle={(title, conversationId) =>
                changeTab(host, tab.id, { title, conversationId })
              }
              onQuote={textQuote}
              onCloudCreated={onCloudCreated}
              cloudProjects={cloudProjects}
              onOpenConversation={onOpenConversation}
              onComputer={onComputer}
              onFork={onFork}
              currentConversationId={currentConversationId}
            />
          </ChatLinks>
        )
      );
    case "terminal":
      return (
        selectedProject && (
          <TerminalPanel
            project={selectedProject}
            active={live}
            bridge={bridge}
            {...(tab.owner && { owner: tab.owner })}
            standalone={{
              sessionId: tab.sessionId,
              title: tab.title,
              ...(tab.owner && { owner: tab.owner }),
              onView: (v: TerminalView) =>
                changeTab(host, tab.id, {
                  phase: v.phase,
                  terminalId: v.terminalId,
                }),
            }}
          />
        )
      );
    case "home":
      return (
        <NewTool
          active={live}
          project={selectedProject}
          bridge={bridge}
          disabled={blocked}
          open={(kind, url) => void launch(kind, url, tab.id)}
          file={(path) => open({ kind: "file", path }, tab.id)}
          canOpenGuide={canOpenGuide}
        />
      );
    case "info":
    case "progress":
      if (!shown) return null;
      return current.kind === "cloud" ? (
        cloud.inspector?.(tab.kind)
      ) : (
        <LocalInspector
          view={tab.kind}
          current={current}
          project={focused}
          snapshot={snapshot}
          models={models}
          agentName={agentName}
          {...(tab.kind === "info" ? summaryActions : {})}
        />
      );
    case "computer":
      return shown ? (
        <ComputerPane onOpenSettings={onOpenComputerSettings} />
      ) : null;
    case "guide":
      return shown ? (
        <GuidePane
          tab={tab}
          active={live}
          blocked={blocked}
          snapshot={snapshot}
          bridge={bridge}
          onPosition={(position) =>
            changeTab(host, tab.id, { position })
          }
          onGuideInput={onGuideInput}
        />
      ) : null;
    case "files":
    case "changes":
      if (
        !reviewContext ||
        tab.projectId !== focused?.id ||
        (!shown && !visited)
      )
        return null;
      return (
        <ReviewPanel
          {...reviewContext}
          mode={tab.kind}
          revision={revision}
          onOpen={(target) => open(target)}
          onRefresh={() => refreshReview((n) => n + 1)}
          refreshDisabled={!live || !focused?.authorized}
        />
      );
    case "preview":
      return (
        shown &&
        tab.projectId === focused?.id &&
        reviewContext && (
          <ReviewPreview
            {...reviewContext}
            target={tab.target}
            editors={editors}
            onOpen={(target) => open(target)}
          />
        )
      );
  }
}
