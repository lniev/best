import { conversationParamsSchema, pluginParamsSchema } from "@best/contracts";
import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { isPluginRoute, originalApiPath } from "./plugin-api-ingress";

const step = "x-best-app-step";
const action = "x-best-app-request";
const auth = "/api/auth/plugin-app/";
const approvals = "/api/agent/mcp/v2/approvals";
const id = pluginParamsSchema.shape.installationId;

export function rejectApi(status = 403) {
  return new Response(null, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

function route(path: string, headers: Headers) {
  const hasStep = headers.has(step);
  const hasAction = headers.has(action);
  if (hasStep || hasAction) {
    if (!id.safeParse(headers.get(step)).success) return;
    if (hasAction && !id.safeParse(headers.get(action)).success) return;
    const match = hasAction
      ? /^\/api\/agent\/plugins\/v2\/([^/]+)\/read\/app\/(input|prepare|decide)$/.exec(
          path,
        )
      : /^\/api\/agent\/plugins\/([^/]+)\/resources$/.exec(path);
    if (match && id.safeParse(match[1]).success) return "app";
    return;
  }
  if (path === auth + "channel" || path === auth + "control") return "auth";
  if (path === approvals) return "list";
  if (path === approvals + "/decision") return "workspace";
  const read =
    /^\/api\/agent\/plugins\/v2\/([^/]+)\/read\/(options|bind|unbind)$/.exec(
      path,
    );
  if (read && id.safeParse(read[1]).success) return "workspace";
  const chat = /^\/api\/agent\/conversations\/([^/]+)\/plugin-messages$/.exec(
    path,
  );
  if (chat && conversationParamsSchema.safeParse({ id: chat[1] }).success)
    return "workspace";
}

function loopback(url: URL) {
  return (
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.hostname.endsWith(".localhost")
  );
}

// Only this branch may see the two private headers. Never fall back to
// rewrite when a reserved request fails validation.
export function pluginApi(request: Request, path: string, web: URL, api: URL) {
  const { headers, method } = request;
  for (const name of headers.keys()) {
    if (name.startsWith("x-best-app-") && name !== step && name !== action)
      return rejectApi();
  }
  if (!headers.has(step) && !headers.has(action) && !isPluginRoute(path))
    return;

  const kind = route(path, headers);
  const get = kind === "list";
  const origin = headers.get("origin");
  const bearer = headers.get("authorization");
  if (
    !kind ||
    originalApiPath() !== path ||
    api.origin === web.origin ||
    method !== (get ? "GET" : "POST") ||
    (origin !== web.origin && !(get && origin === null)) ||
    headers.get("sec-fetch-site") !== "same-origin" ||
    !bearer ||
    !/^Bearer [A-Za-z0-9._~-]+$/.test(bearer) ||
    headers.has("content-encoding") ||
    headers.has("content-transfer-encoding") ||
    (get
      ? request.body ||
        headers.has("transfer-encoding") ||
        (headers.get("content-length") ?? "0") !== "0"
      : !request.body || headers.get("content-type") !== "application/json")
  )
    return rejectApi();

  const outgoing: Record<string, string> = {
    authorization: bearer,
    "sec-fetch-site": "same-origin",
    "accept-encoding": "identity",
  };
  if (origin) outgoing.origin = origin;
  // The V2 approval guard compares the original Origin with Host. Only
  // these two routes need the configured public authority on the API hop.
  if (path === approvals || path === approvals + "/decision")
    outgoing.host = web.host;
  if (!get) outgoing["content-type"] = "application/json";
  if (kind === "auth" || kind === "app") {
    if (
      process.env.WEB_ORIGIN !== web.origin ||
      (web.protocol !== "https:" &&
        (process.env.NODE_ENV === "production" || !loopback(web))) ||
      (api.protocol !== "https:" && !loopback(api))
    )
      return rejectApi();
    if (kind === "auth") {
      const cookies = (headers.get("cookie") ?? "")
        .split(";")
        .map((item) => item.trim())
        .filter((item) => item.startsWith("best_refresh="));
      if (
        cookies.length !== 1 ||
        !/^best_refresh=[A-Za-z0-9_-]{43}$/.test(cookies[0])
      )
        return rejectApi();
      outgoing.cookie = cookies[0];
    } else {
      outgoing[step] = headers.get(step)!;
      if (headers.has(action)) outgoing[action] = headers.get(action)!;
    }
  }
  return forward(request, api, path, outgoing);
}

async function forward(
  request: Request,
  api: URL,
  path: string,
  headers: Record<string, string>,
) {
  // Only the bounded JSON command is buffered. Never clone/read the reply.
  try {
    const max = 100 * 1024;
    if (Number(request.headers.get("content-length")) > max)
      return rejectApi(413);
    let body: Uint8Array | undefined;
    if (request.body) {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let length = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > max) {
          void reader.cancel().catch(() => {});
          return rejectApi(413);
        }
        chunks.push(value);
      }
      if (!length) return rejectApi(400);
      body = Buffer.concat(chunks, length);
    }
    request.signal.throwIfAborted();
    const send = api.protocol === "https:" ? https : http;
    return await new Promise<Response>((resolve, reject) => {
      const upstream = send(
        api,
        {
          path,
          headers,
          method: request.method,
          signal: request.signal,
          agent: false,
          // An HTTP Host override must never change the TLS server identity.
          servername:
            isIP(api.hostname) || api.hostname.startsWith("[")
              ? ""
              : api.hostname,
        },
        (response) => resolve(relay(response)),
      );
      upstream.on("error", reject);
      upstream.end(body);
    });
  } catch {
    return rejectApi(502);
  }
}

function relay(response: IncomingMessage) {
  const status = response.statusCode ?? 502;
  const cache = response.headers["cache-control"] ?? "";
  const noStore = /(?:^|,)\s*no-store\s*(?:,|$)/i.test(cache);
  if (
    status < 200 ||
    status > 599 ||
    (status >= 300 && status < 400) ||
    response.headers["content-encoding"] ||
    (status < 300 && !noStore)
  ) {
    response.destroy();
    return rejectApi(502);
  }
  const headers = new Headers({
    "x-content-type-options": "nosniff",
    "x-accel-buffering": "no",
    "cache-control": noStore ? cache : "no-store",
  });
  for (const name of [
    "content-type",
    "x-request-id",
    "x-vercel-ai-ui-message-stream",
    "x-chat-error",
  ]) {
    const value = response.headers[name];
    if (typeof value === "string") headers.set(name, value);
  }
  if (
    /^(?:application\/x-ndjson|text\/event-stream)\b/i.test(
      headers.get("content-type") ?? "",
    ) &&
    !/\bno-transform\b/i.test(cache)
  )
    headers.append("cache-control", "no-transform");
  if (status === 204 || status === 205) {
    response.resume();
    return new Response(null, { status, headers });
  }
  return new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
    status,
    headers,
  });
}
