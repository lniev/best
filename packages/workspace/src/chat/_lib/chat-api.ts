import type {
  AvailableModelList,
  Conversation,
  ConversationList,
  ConversationQueryDto,
  CreateConversationDto,
  MessageList,
  MessageQueryDto,
  UpdateConversationDto,
} from "@best/contracts";
import type { GeneratedApi } from "../../api";
import { ApiError } from "@best/api-client";
import { ErrorCode } from "@best/contracts";

export function listAvailableModels(
  api: GeneratedApi,
  signal: AbortSignal,
): Promise<AvailableModelList> {
  return api.listAvailableModels({ baseUrl: window.location.origin, signal });
}

export function getConversation(
  api: GeneratedApi,
  id: string,
  signal?: AbortSignal,
): Promise<Conversation> {
  return api.getConversation(id, { baseUrl: window.location.origin, signal });
}

export function createConversation(
  api: GeneratedApi,
  input: Required<CreateConversationDto>,
  signal?: AbortSignal,
): Promise<Conversation> {
  return api.createConversation(input, {
    baseUrl: window.location.origin,
    signal,
    replay: false,
  });
}

export async function listConversations(
  api: GeneratedApi,
  query: ConversationQueryDto,
  signal?: AbortSignal,
): Promise<ConversationList> {
  const options = { baseUrl: window.location.origin, signal };
  try {
    return await api.listConversations(query, options);
  } catch (error) {
    // Older deployments reject unknown query keys. Retry only read-only
    // version negotiation, never auth failures or generation requests.
    if (!query.partsVersion || signal?.aborted || !(error instanceof ApiError) ||
        error.status !== 400 || error.code !== ErrorCode.INVALID_PARAMS) throw error;
    const { partsVersion: _version, ...legacy } = query;
    return api.listConversations(legacy, options);
  }
}

export async function listMessages(
  api: GeneratedApi,
  id: string,
  query: MessageQueryDto,
  signal?: AbortSignal,
): Promise<MessageList> {
  const options = { baseUrl: window.location.origin, signal };
  try {
    return await api.listMessages(id, query, options);
  } catch (error) {
    if (!query.partsVersion || query.locateMessageId || signal?.aborted ||
        !(error instanceof ApiError) || error.status !== 400 ||
        error.code !== ErrorCode.INVALID_PARAMS) throw error;
    const { partsVersion: _version, ...legacy } = query;
    return api.listMessages(id, legacy, options);
  }
}

export function updateConversation(
  api: GeneratedApi,
  id: string,
  input: UpdateConversationDto,
  signal?: AbortSignal,
): Promise<Conversation> {
  return api.updateConversation(id, input, {
    baseUrl: window.location.origin,
    signal,
    replay: false,
  });
}

export async function deleteConversation(
  api: GeneratedApi,
  id: string,
  signal?: AbortSignal,
) {
  await api.deleteConversation(id, {
    baseUrl: window.location.origin,
    signal,
    replay: false,
  });
}
