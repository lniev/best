import { createRoot } from "react-dom/client";
import { createWorkspaceClients } from "@best/workspace/clients";
import type { LocalMcpBridge } from "@best/workspace";
import { DesktopScreen } from "./screen";
import "./styles.css";

const clients = createWorkspaceClients();
const win = window as Window & {
  bestLocalMcp?: LocalMcpBridge;
  bestMcpDiscovery?: {
    request(input: unknown): Promise<Awaited<ReturnType<NonNullable<LocalMcpBridge["discovered"]>>>>;
  };
};
const legacyMcp = win.bestLocalMcp;
const discovery = win.bestMcpDiscovery;
const localMcp: LocalMcpBridge | undefined =
  legacyMcp || discovery
    ? {
        ...(legacyMcp?.openLocalManager ? { openLocalManager: () => legacyMcp.openLocalManager!() } : {}),
        ...(legacyMcp?.listLocalMcpTools ? { listLocalMcpTools: () => legacyMcp.listLocalMcpTools!() } : {}),
        ...(discovery ? { discovered: (input) => discovery.request(input) } : {}),
      }
    : undefined;
createRoot(document.getElementById("root")!).render(
  <DesktopScreen clients={clients} localMcp={localMcp} />,
);
