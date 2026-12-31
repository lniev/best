import { createElement, type ReactNode } from "react";
import { ArrowUpRight, Globe } from "lucide-react";

// Both hosts render the verified destination. Only the host decides whether
// the trigger is a normal web anchor or an in-app browser action.
export function WebLinkLabel({ address, children }: { address: string; children?: ReactNode }) {
  const url = new URL(address);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const raw = typeof children === "string" && (
    children === address || children.replace(/\/$/, "") === address.replace(/\/$/, "") ||
    (local && !children.startsWith("http") && address.startsWith("http://" + children))
  );
  return createElement("span", { "data-web-target": "" },
    local ? createElement("i", { "aria-hidden": true }) : createElement(Globe, { "aria-hidden": true }),
    createElement("bdi", null, children || address),
    !raw && createElement("small", null, url.host),
    createElement(ArrowUpRight, { "aria-hidden": true }),
  );
}
