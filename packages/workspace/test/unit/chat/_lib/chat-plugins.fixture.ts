import type { PluginCatalogSnapshotV2 } from "@best/contracts";
import type { BoundPluginTool } from "../../../../src/_hooks/use-workspace-plugin-bindings";
import { chatPluginTools } from "../../../../src/chat/_lib/chat-plugins";
import type { ChatViewProps } from "../../../../src/chat/_lib/chat-view";

export const id = () => crypto.randomUUID();
export function calendar() {
  const lease = new AbortController();
  const at = {
    installationId: id(),
    expectedRevisionId: id(),
    expectedVersion: 4,
  };
  const link = {
    ref: "listEvents",
    linkId: id(),
    toolId: "mcp.t00000000000040008000000000000001@2",
    revision: 7,
  };
  const bound: BoundPluginTool = {
    link,
    connectionId: id(),
    serviceId: id(),
    service: "本人日历",
    name: link.ref,
    origin: "https://calendar.example",
    hasCredential: true,
  };
  const catalog: PluginCatalogSnapshotV2 = {
    protocolVersion: 2,
    userId: 1,
    catalogVersion: 4,
    pinsVersion: 1,
    pinnedIds: [],
    list: [
      {
        installationId: at.installationId,
        revisionId: at.expectedRevisionId,
        version: at.expectedVersion,
        enabled: true,
        source: "directory",
        removing: false,
        pluginId: "calendar-a",
        icon: null,
        packageDigest: "b".repeat(64),
        name: "日历甲",
        kind: "hybrid",
        packageVersion: "1.0.0",
        sidebarView: "month",
        openViews: ["month"],
        unsupported: [],
        requestedPermissions: [],
        readDeclaration: {
          kind: "remote-read",
          version: 1,
          mcp: [{ id: "calendar", label: "日历", transport: "remote" }],
          tools: [{ id: link.ref, name: bound.name, binding: "calendar" }],
          chatTools: [link.ref],
        },
      },
    ],
  };
  const targets = [bound];
  let reads = 0;
  const tools = (view: ChatViewProps["tools"]) =>
    chatPluginTools(view, {
      catalogV2: catalog,
      busy: false,
      readTools: {
        async sources() {
          reads++;
          return {
            at,
            sidebarView: "month",
            tools: targets,
            signal: lease.signal,
            current: () => !lease.signal.aborted,
          };
        },
      },
    });
  return {
    catalog,
    targets,
    bound,
    at,
    link,
    tools,
    reads: () => reads,
    lease,
  };
}
