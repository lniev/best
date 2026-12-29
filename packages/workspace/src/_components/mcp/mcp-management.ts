import type {
  DeleteMcpConnectionQuery,
  DiscoveredMcpList,
  DiscoveredMcpRequest,
  McpConnection,
  McpConnectionList,
  McpCredentialReplace,
  McpDiscovery,
  McpEnabledChange,
  McpRemoteCreate,
  McpRemoteReplace,
  McpRevision,
  McpToolChange,
  McpToolList,
} from "@best/contracts";

export interface McpManagementApi {
  listMcpConnections(signal: AbortSignal): Promise<McpConnectionList>;
  createMcpConnection(
    body: McpRemoteCreate,
    signal: AbortSignal,
  ): Promise<McpConnection>;
  replaceMcpConnection(
    id: string,
    body: McpRemoteReplace,
    signal: AbortSignal,
  ): Promise<McpConnection>;
  setMcpConnectionEnabled(
    id: string,
    body: McpEnabledChange,
    signal: AbortSignal,
  ): Promise<McpConnection>;
  replaceMcpCredential(
    id: string,
    body: McpCredentialReplace,
    signal: AbortSignal,
  ): Promise<McpConnection>;
  deleteMcpConnection(
    id: string,
    query: DeleteMcpConnectionQuery,
    signal: AbortSignal,
  ): Promise<null>;
  discoverMcpTools(
    id: string,
    body: McpRevision,
    signal: AbortSignal,
  ): Promise<McpDiscovery>;
  listMcpTools(id: string, signal: AbortSignal): Promise<McpToolList>;
  setMcpToolEnabled(
    id: string,
    body: McpToolChange,
    signal: AbortSignal,
  ): Promise<McpConnection>;
}
export type McpManagement = {
  api: McpManagementApi;
  openLocalManager?: () => Promise<void>;
  clearWebAppData?: () => void;
  discovered?: (request: DiscoveredMcpRequest) => Promise<DiscoveredMcpList>;
};
