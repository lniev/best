"use client";

import type { AuthSnapshot } from "@best/auth-client";
import type { AvailableModel, CloudProjectRequest, Conversation, LocalSkillBridge } from "@best/contracts";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createQueryClient, type WorkspaceClients } from "./clients";

export type ProjectFileAccess = {
  projectId: string;
  name: string;
  scope?: string;
  request(input: CloudProjectRequest): Promise<void>;
};

export type ProjectConversationRow = (
  row: Conversation,
  leading?: ReactNode,
  trailing?: ReactNode,
) => ReactNode;

// Desktop supplies the provider controls. Cloud routing, chat transport and
// the shared conversation frame remain owned by the workspace.
export type AgentChatSlots = {
  picker: ReactNode;
  projects?: (
    search: string,
    rows: readonly Conversation[],
    renderRow: ProjectConversationRow,
    current?: string,
  ) => ReactNode;
  conversationProjects?: {
    choices: readonly { id: string; name: string; alias?: string }[];
    owners: ReadonlyMap<string, string>;
    move(id: string, projectId?: string): void;
  };
  thread: ReactNode;
  title: string;
  manager: ReactNode;
  browserSettings?: ReactNode;
  computerSettings?: ReactNode;
  resourceProjects?: import("./chat/_components/resource-space/model").ProjectSource;
  resourceReveal?: number;
  workbench?: (content: ReactNode, heading: ReactNode, covered?: boolean) => ReactNode;
  openUrl?(url: string): void;
  revealChat?: () => void;
  onNew(): void;
  newLabel: string;
  newDisabled?: boolean;
};

export type LocalAgentPanelProps = {
  userId: number;
  /** Desktop device profile only. Keep the current local view open during sign-in. */
  requestLogin?(): void;
  active: boolean;
  local: boolean;
  managing: boolean;
  cloudBusy: boolean;
  cloud: {
    setProjectFiles?(access?: ProjectFileAccess): void;
    inspector?: (view: "info" | "progress") => ReactNode;
    appendQuote?(text: string): void;
    current: string | null;
    draftSlot: string;
    created?: { slot: string; id: string };
    removed?: string;
    title: string | null;
    history: readonly { id: string; title: string }[];
    select(id: string): void;
  };
  render(slots?: AgentChatSlots): ReactNode;
  openChat(local: boolean): void;
  openManager(): void;
  openBrowserSettings?(): void;
  openComputerSettings?(): void;
  models?: AvailableModel[];
  checkingModels: boolean;
  reloadModels(): void;
  newCloudChat?: (slot?: string) => void;
  onApprovalChange(pending: boolean): void;
};

export type LocalViewPreference = {
  read(userId: number): boolean;
  save(userId: number, local: boolean): void;
};

type ExtensionSlots = {
  requestLogin?(): void;
  backendPlugins?: (userId: number) => ReactNode;
  directory?: ReactNode;
  tasks?: ReactNode;
  localAgent?: (props: LocalAgentPanelProps) => ReactNode;
  localView?: LocalViewPreference;
  localSkills?: LocalSkillBridge;
};
const ExtensionSlotsContext = createContext<ExtensionSlots | undefined>(
  undefined,
);

export function useExtensionSlots() {
  return useContext(ExtensionSlotsContext);
}

const ClientsContext = createContext<WorkspaceClients | undefined>(undefined);

const loading: AuthSnapshot = { status: "loading", user: null };
const getServerSnapshot = () => loading;
const subscribeOnServer = () => () => {};

export function useSession() {
  const auth = useContext(ClientsContext)?.auth;
  const session = useSyncExternalStore(
    auth?.subscribe ?? subscribeOnServer,
    auth?.getSnapshot ?? getServerSnapshot,
    getServerSnapshot,
  );
  return { session, auth };
}

export function WorkspaceProvider({
  clients,
  extensionSlots,
  children,
}: {
  clients?: WorkspaceClients;
  extensionSlots?: ExtensionSlots;
  children: ReactNode;
}) {
  useEffect(() => {
    if (clients?.auth.getSnapshot().status === "loading") {
      void clients.auth.restore();
    }
  }, [clients]);

  return (
    <QueryClientProvider client={clients?.query ?? createQueryClient()}>
      <ClientsContext.Provider value={clients}>
        <ExtensionSlotsContext.Provider value={extensionSlots}>
          {children}
        </ExtensionSlotsContext.Provider>
      </ClientsContext.Provider>
    </QueryClientProvider>
  );
}
