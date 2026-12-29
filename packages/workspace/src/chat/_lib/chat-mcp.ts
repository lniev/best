import {
  mcpConnectionListSchema,
  mcpDiscoverySchema,
  mcpSelectionSchema,
  mcpToolListSchema,
  type McpApprovalList,
  type McpConnection,
  type McpConnectionList,
  type McpDecision,
  type McpDiscovery,
  type McpTool,
  type McpToolList,
} from "@best/contracts";

// One stable instance per authenticated login. Abort on invalidation, including
// a change of ACL or desktop lease. Never pass a session or device proof here.
export interface ChatMcpApi {
  signal: AbortSignal;
  listMcpConnections(signal: AbortSignal): Promise<McpConnectionList>;
  listMcpTools(id: string, signal: AbortSignal): Promise<McpToolList>;
  listMcpApprovals(signal: AbortSignal): Promise<McpApprovalList>;
  decideMcpApproval(body: McpDecision, signal: AbortSignal): Promise<null>;
  listLocalMcpTools?(signal: AbortSignal): Promise<readonly McpDiscovery[]>;
}

export type ChatTool = Pick<
  McpTool,
  | "id"
  | "name"
  | "description"
  | "connectionId"
  | "serviceId"
  | "transport"
  | "revision"
> & { service: string; hasCredential: boolean };

export async function loadChatTools(api: ChatMcpApi, cancel: AbortSignal) {
  const signal = AbortSignal.any([api.signal, cancel]);
  signal.throwIfAborted();
  const { list } = mcpConnectionListSchema.parse(
    await api.listMcpConnections(signal),
  );
  const items: ChatTool[] = [];
  const connections = new Set<string>();
  const services = new Set<string>();
  const ids = new Set<string>();
  function add(connection: McpConnection, tools: McpToolList) {
    const {
      connectionId,
      serviceId,
      transport,
      revision,
      label,
      hasCredential,
    } = connection;
    if (connections.has(connectionId) || services.has(serviceId))
      throw new Error("工具连接重复");
    connections.add(connectionId);
    services.add(serviceId);
    for (const tool of tools.list) {
      const key = tool.id.split("@")[0];
      if (
        tool.connectionId !== connectionId ||
        tool.serviceId !== serviceId ||
        tool.transport !== transport ||
        tool.revision !== revision ||
        ids.has(key)
      )
        throw new Error("工具目录已变更");
      ids.add(key);
      if (tool.status === "available") {
        const { id, name, description } = tool;
        items.push({
          id,
          name,
          description,
          service: label,
          hasCredential,
          connectionId,
          serviceId,
          transport,
          revision,
        });
      }
    }
  }
  for (const connection of list) {
    signal.throwIfAborted();
    if (connection.transport !== "streamable-http")
      throw new Error("远程目录无效");
    if (connection.status !== "available") continue;
    const tools = await api.listMcpTools(connection.connectionId, signal);
    add(connection, mcpToolListSchema.parse(tools));
  }
  signal.throwIfAborted();
  if (api.listLocalMcpTools) {
    for (const entry of await api.listLocalMcpTools(signal)) {
      const { connection, tools } = mcpDiscoverySchema.parse(entry);
      if (connection.transport !== "stdio") throw new Error("本机目录无效");
      add(connection, tools);
    }
  }
  signal.throwIfAborted();
  return items;
}

export function sameTool(a: ChatTool, b: ChatTool) {
  return (
    a.id === b.id &&
    a.connectionId === b.connectionId &&
    a.serviceId === b.serviceId &&
    a.transport === b.transport &&
    a.revision === b.revision &&
    a.service === b.service &&
    a.name === b.name &&
    a.hasCredential === b.hasCredential &&
    a.description === b.description
  );
}

export function toolSelection(selected: ChatTool[]) {
  return selected.length
    ? {
        mcpSelection: mcpSelectionSchema.parse({
          toolIds: selected.map(({ id }) => id),
        }),
      }
    : {};
}

export async function checkChatTools(
  api: ChatMcpApi,
  selected: ChatTool[],
  signal: AbortSignal,
) {
  const tools = await loadChatTools(api, signal);
  return selected.every((item) => tools.some((tool) => sameTool(item, tool)));
}
