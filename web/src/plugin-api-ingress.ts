import { AsyncLocalStorage } from "node:async_hooks";
import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";

// Next strips e.g. .rsc and ?_rsc. Node drops duplicate Authorization,
// Host and Content-Type. Observe before both transformations. Keep only
// a canonical path, never a query string, credentials or a wire header.
// Instrumentation and Proxy have separate bundles in the same Node process.
const runtime = globalThis as typeof globalThis & {
  bestApiIngress?: AsyncLocalStorage<string | null>;
};

export function observeApiIngress() {
  if (runtime.bestApiIngress) return;
  const ingress = new AsyncLocalStorage<string | null>();
  runtime.bestApiIngress = ingress;
  subscribe("http.server.request.start", (event) => {
    const { request, response } = event as {
      request: IncomingMessage;
      response: ServerResponse;
    };
    const raw = request.url ?? "";
    if (
      !isPluginRoute(raw) &&
      request.headers["x-best-app-step"] === undefined
    ) {
      ingress.enterWith(null);
      return;
    }
    if (request.method === "POST") {
      // Next replaces the original request stream after Proxy returns.
      // A socket reset during a long response can then emit an unhandled
      // request error even though Next already signalled the disconnect.
      response.once("close", () => {
        if (!response.writableFinished && !request.listenerCount("error"))
          request.once("error", () => {});
      });
    }
    // Reset for every message, including pipelined requests on one socket.
    ingress.enterWith(
      /^\/api\/[a-zA-Z0-9_/-]+$/.test(raw) &&
        request.headersDistinct.host?.length === 1 &&
        [
          "authorization",
          "content-type",
          "origin",
          "sec-fetch-site",
          "x-best-app-step",
          "x-best-app-request",
          "cookie",
        ].every((name) => (request.headersDistinct[name]?.length ?? 0) <= 1)
        ? raw
        : null,
    );
  });
}

export function originalApiPath() {
  return runtime.bestApiIngress?.getStore();
}

export function isPluginRoute(path: string) {
  return /^\/api\/(?:auth\/plugin-app|agent\/(?:plugins\/v2\/(?:[^/]+\/)?read|conversations\/(?:[^/]+\/)?plugin-messages|mcp\/v2))(?:[/?]|$)/i.test(
    path,
  );
}
