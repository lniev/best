import { ApiError, type FetchOptions } from "@best/api-client";
import {
  deleteMcpConnectionQuerySchema,
  discoveredMcpListSchema,
  discoveredMcpRequestSchema,
  mcpApprovalListSchema,
  mcpConnectionListSchema,
  mcpConnectionParamsSchema,
  mcpConnectionSchema,
  mcpCredentialReplaceSchema,
  mcpDecisionSchema,
  mcpDiscoverySchema,
  mcpEnabledChangeSchema,
  mcpRemoteCreateSchema,
  mcpRemoteReplaceSchema,
  mcpRevisionSchema,
  mcpToolChangeSchema,
  mcpToolListSchema,
  type DiscoveredMcpList,
  type DiscoveredMcpRequest,
  type McpDiscovery,
} from "@best/contracts";
import type { GeneratedApi } from "../api";
import type {
  McpManagement,
  McpManagementApi,
} from "../_components/mcp/mcp-management";
import type { ChatMcpApi } from "../chat/_lib/chat-mcp";

export interface LocalMcpBridge {
  openLocalManager?(): Promise<void>;
  listLocalMcpTools?(): Promise<readonly McpDiscovery[]>;
  discovered?(input: DiscoveredMcpRequest): Promise<DiscoveredMcpList>;
}

function connectionId(id: string) {
  return mcpConnectionParamsSchema.parse({ connectionId: id }).connectionId;
}

function remote(value: unknown) {
  const result = mcpConnectionSchema.parse(value);
  if (result.transport !== "streamable-http")
    throw new ApiError("validation", "远程服务类型无效");
  return result;
}

// Use the generated functions directly. Query and mutation caches must never
// retain credentials, decisions or pending previews.
export function createMcpApi(
  api: GeneratedApi,
  login: AbortSignal,
  invalidate: () => void,
  local?: LocalMcpBridge,
) {
  async function run<T>(
    cancel: AbortSignal,
    execute: (options: FetchOptions) => Promise<T>,
    changesDirectory = false,
  ) {
    const signal = AbortSignal.any([login, cancel]);
    signal.throwIfAborted();
    try {
      const result = await execute({
        baseUrl: window.location.origin,
        signal,
        replay: false,
        cache: "no-store",
      });
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (
        !changesDirectory &&
        !signal.aborted &&
        error instanceof ApiError &&
        [401, 403, 404, 409].includes(error.status)
      )
        invalidate();
      throw error;
    } finally {
      // Discovery invalidates the previous revision even if the HTTP request
      // fails or the user stops waiting before publication.
      if (changesDirectory && !login.aborted) invalidate();
    }
  }

  const managementApi: McpManagementApi = {
    listMcpConnections: (signal) =>
      run(signal, async (options) =>
        mcpConnectionListSchema.parse(await api.listMcpConnections(options)),
      ),
    listMcpTools: (id, signal) =>
      run(signal, async (options) => {
        const tools = mcpToolListSchema.parse(
          await api.listMcpTools(connectionId(id), options),
        );
        if (
          tools.list.some(
            (tool) =>
              tool.connectionId !== id || tool.transport !== "streamable-http",
          )
        )
          throw new ApiError("validation", "远程工具目录无效");
        return tools;
      }),
    createMcpConnection: (body, signal) =>
      run(
        signal,
        async (options) =>
          remote(
            await api.createMcpConnection(
              mcpRemoteCreateSchema.parse(body),
              options,
            ),
          ),
        true,
      ),
    replaceMcpConnection: (id, body, signal) =>
      run(
        signal,
        async (options) =>
          remote(
            await api.replaceMcpConnection(
              connectionId(id),
              mcpRemoteReplaceSchema.parse(body),
              options,
            ),
          ),
        true,
      ),
    setMcpConnectionEnabled: (id, body, signal) =>
      run(
        signal,
        async (options) =>
          remote(
            await api.setMcpConnectionEnabled(
              connectionId(id),
              mcpEnabledChangeSchema.parse(body),
              options,
            ),
          ),
        true,
      ),
    replaceMcpCredential: (id, body, signal) =>
      run(
        signal,
        async (options) =>
          remote(
            await api.replaceMcpCredential(
              connectionId(id),
              mcpCredentialReplaceSchema.parse(body),
              options,
            ),
          ),
        true,
      ),
    deleteMcpConnection: (id, query, signal) =>
      run(
        signal,
        (options) =>
          api.deleteMcpConnection(
            connectionId(id),
            deleteMcpConnectionQuerySchema.parse(query),
            options,
          ),
        true,
      ),
    discoverMcpTools: (id, body, signal) =>
      run(
        signal,
        async (options) => {
          const result = mcpDiscoverySchema.parse(
            await api.discoverMcpTools(
              connectionId(id),
              mcpRevisionSchema.parse(body),
              options,
            ),
          );
          remote(result.connection);
          return result;
        },
        true,
      ),
    setMcpToolEnabled: (id, body, signal) =>
      run(
        signal,
        async (options) =>
          remote(
            await api.setMcpToolEnabled(
              connectionId(id),
              mcpToolChangeSchema.parse(body),
              options,
            ),
          ),
        true,
      ),
  };

  const management: McpManagement = { api: managementApi };
  if (local?.openLocalManager) {
    const openLocalManager = local.openLocalManager;
    management.openLocalManager = () =>
      run(login, () => openLocalManager(), true);
  }
  const discovered = local?.discovered;
  if (discovered) {
    management.discovered = (input) =>
      run(
        login,
        async () =>
          discoveredMcpListSchema.parse(
            await discovered(discoveredMcpRequestSchema.parse(input)),
          ),
        false,
      );
  }

  function chat(directory: AbortSignal): ChatMcpApi {
    const signal = AbortSignal.any([login, directory]);
    const scope = (cancel: AbortSignal) => AbortSignal.any([signal, cancel]);
    const client: ChatMcpApi = {
      signal,
      listMcpConnections: (cancel) =>
        managementApi.listMcpConnections(scope(cancel)),
      listMcpTools: (id, cancel) =>
        managementApi.listMcpTools(id, scope(cancel)),
      listMcpApprovals: (cancel) =>
        run(scope(cancel), async (options) =>
          mcpApprovalListSchema.parse(await api.listMcpApprovals(options)),
        ),
      decideMcpApproval: (body, cancel) =>
        run(scope(cancel), (options) =>
          api.decideMcpApproval(mcpDecisionSchema.parse(body), options),
        ),
    };
    if (local?.listLocalMcpTools) {
      const listLocalMcpTools = local.listLocalMcpTools;
      client.listLocalMcpTools = (cancel) =>
        run(scope(cancel), () => listLocalMcpTools());
    }
    return client;
  }
  return { management, chat };
}
