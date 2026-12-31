import type {
  AvailableModel,
  AgentUsage,
  CloudAttachment,
  CloudReasoningEffort,
  ChatMessage,
  ChatMessageSkill,
  Conversation,
  UpdateConversationDto,
} from "@best/contracts";

import type { ChatMcpApi, ChatTool } from "./chat-mcp";
import type { ChatPlugin, ChatPluginChoice } from "./chat-plugins";
import type { Confirmation } from "./chat-approvals";

export type ChatModel =
  | { kind: "loading" | "error" | "empty" }
  | {
      kind: "select";
      refreshing?: boolean;
      options: AvailableModel[];
      selected?: AvailableModel;
      revoked: boolean;
      reasoningEffort?: CloudReasoningEffort;
      onReasoningEffort?(value: CloudReasoningEffort): void;
    };

export interface ChatViewProps {
  userId: string;
  tools?: {
    api: ChatMcpApi;
    userId?: number;
    plugins?: readonly ChatPlugin[];
    plugin?: ChatPluginChoice;
    pluginExpired?: boolean;
    choose?: (personal: ChatTool[], plugin?: ChatPluginChoice) => void;
    epoch: number;
    selected: ChatTool[];
    change: (tools: ChatTool[]) => void;
  };
  confirmation?: Confirmation;
  conversationId: string | null;
  currentTitle: string | null;
  model: ChatModel | null;
  onSelectModel: (id: string) => void;
  onReloadModels: () => void;
  search: string;
  onSearchChange: (value: string) => void;
  onUpdateConversation: (
    id: string,
    input: UpdateConversationDto,
  ) => Promise<void>;
  onDeleteConversation: (id: string) => Promise<void>;
  conversationsError: string | null;
  onReloadConversations: () => void;
  conversations: Conversation[];
  messages: ChatMessage[];
  searchTarget?: { term: string; messageId: string; partId: string };
  searchExcerpt?: ChatMessage;
  onCloseSearch?: () => void;
  pluginHistory?: ReadonlySet<ChatMessage>;
  draft: string;
  draftSlot?: string;
  projectFiles?: {
    name: string;
    enabled: boolean;
    suspended: boolean;
    toggle(): void;
  };
  attachments?: CloudAttachment[];
  onAttachmentsChange?(next: CloudAttachment[]): void;
  usage?: AgentUsage;
  queue?: {
    items: { id: string; content: string; model: AvailableModel }[];
    cancel(id: string): void;
    canEnqueue: boolean;
    enqueue(): void;
  };
  turnControl?: {
    action: "background" | "stop";
    pending: boolean;
    run(): void;
  };
  skill: ChatMessageSkill | null;
  onSkillChange: (skill: ChatMessageSkill | null) => void;
  onRecoverDraft?: () => void;
  onDraftChange: (value: string) => void;
  onNew: () => void;
  onSelect: (id: string) => void;
  onSend: () => void;
  onStop: () => void;
  onRetry: (assistantMessageId: string) => "checking" | void;
  onReload: () => void;
  onMoreConversations: () => void;
  onOlderMessages: () => void;
  hasMoreConversations: boolean;
  hasOlderMessages: boolean;
  loadingConversations: boolean;
  loadingMessages: boolean;
  inspectorUnavailable?: boolean;
  loadingMoreConversations: boolean;
  loadingOlderMessages: boolean;
  sending: boolean;
  canStop: boolean;
  sendDisabled?: boolean;
  retryableId: string | null;
  checkingRetryId: string | null;
  error: string | null;
}
