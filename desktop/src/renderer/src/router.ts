import type { WorkspaceRouter } from "@best/workspace";

const loginPrefix = "/login?returnTo=";

// Only match the shape of a local route. The workspace validates UUIDs
// against the shared contract before requesting a conversation.
function chatPath(path: string) {
  if (path === "/" || path === "/chat") return "/chat";
  if (/^\/chat\/[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}$/.test(path))
    return path.toLowerCase();
}

function allowedPath(path: string) {
  if (path === "/login") return path;
  if (!path.startsWith(loginPrefix)) return chatPath(path);

  const target = new URLSearchParams(path.slice("/login".length)).get(
    "returnTo",
  );
  if (!target || path !== loginPrefix + encodeURIComponent(target)) return;
  const chat = chatPath(target);
  if (chat) return loginPrefix + encodeURIComponent(chat);
}

export function readRoute(hash: string) {
  const path = hash.slice(1);
  if (path === "/login" || path.startsWith("/login?")) {
    return {
      login: true,
      search: allowedPath(path)?.slice("/login".length) ?? "",
    } as const;
  }
  // Keep a malformed conversation distinct from a new chat.
  const id = path.startsWith("/chat/")
    ? (chatPath(path)?.slice("/chat/".length) ?? "")
    : undefined;
  return { login: false, id } as const;
}

export function getSearch() {
  const route = readRoute(window.location.hash);
  return route.login ? route.search : "";
}

export function createRouter(setHash: (hash: string) => void): WorkspaceRouter {
  function navigate(method: "pushState" | "replaceState", path: string) {
    const target = allowedPath(path);
    const hash = window.location.hash;
    if (!target || hash === "#" + target) return;
    // The initial document already represents a new chat.
    if (target === "/chat" && (!hash || hash === "#/")) method = "replaceState";
    window.history[method](null, "", "#" + target);
    // History writes fire neither popstate nor hashchange.
    setHash(window.location.hash);
  }
  return {
    push: (path) => navigate("pushState", path),
    replace: (path) => navigate("replaceState", path),
  };
}
