import { createRoot } from "react-dom/client";
import { getLocalAgent } from "@best/desktop-sdk";
import { createWorkspaceClients } from "@best/workspace/clients";
import { CopyTextContext, type LocalMcpBridge } from "@best/workspace";
import { DesktopScreen } from "./screen";
import "./styles.css";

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
export async function start() {
  const agent = getLocalAgent();
  const startup = await agent?.startup?.().catch(() => "local");
  const clients = createWorkspaceClients({
    startAnonymous: startup === "local" || startup === "offline",
  });
  const screen = <DesktopScreen clients={clients} localMcp={localMcp} cloudConfigured={startup !== "offline"} />;
  createRoot(document.getElementById("root")!).render(
    agent?.copyText ? <CopyTextContext.Provider value={agent.copyText}>{screen}</CopyTextContext.Provider> : screen,
  );
}
