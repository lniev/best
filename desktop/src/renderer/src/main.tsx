import { createRoot } from "react-dom/client";
import { getLocalAgent } from "@best/desktop-sdk";
import { createWorkspaceClients } from "@best/workspace/clients";
import type { LocalMcpBridge } from "@best/workspace";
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
async function start() {
  const startup = await getLocalAgent()?.startup?.().catch(() => "local");
  const clients = createWorkspaceClients({
    startAnonymous: startup === "local" || startup === "offline",
  });
  createRoot(document.getElementById("root")!).render(
    <DesktopScreen clients={clients} localMcp={localMcp} cloudConfigured={startup !== "offline"} />,
  );
}
void start();
