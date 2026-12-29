import { conversationParamsSchema } from "@best/contracts";

export interface WorkspaceRouter {
  push(path: string, options?: { scroll?: boolean }): void;
  replace(path: string, options?: { scroll?: boolean }): void;
}

export function conversationRoute(id?: string | string[]) {
  if (id === undefined) return null;
  return (
    conversationParamsSchema.safeParse({ id }).data?.id.toLowerCase() ?? ""
  );
}

export function loginPath(routeId: string | null) {
  const target = routeId ? "/chat/" + routeId : "/chat";
  return "/login?returnTo=" + encodeURIComponent(target);
}

export function returnPath(search: string, fallback: "/" | "/chat") {
  const path = new URLSearchParams(search).get("returnTo");
  if (path === "/chat") return path;
  if (fallback === "/" && path && /^\/(?:[?#]|$)/.test(path)) return path;
  if (path?.startsWith("/chat/")) {
    const parsed = conversationParamsSchema.safeParse({ id: path.slice(6) });
    if (parsed.success) return `/chat/${parsed.data.id}`;
  }
  return fallback;
}
