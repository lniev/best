import { pluginParamsSchema } from "@best/contracts";
import { NextResponse, type NextRequest } from "next/server";
import { pluginApi, rejectApi } from "./plugin-api-proxy";

function parseOrigin(value: string) {
  const url = URL.parse(value);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.href !== url.origin + "/"
  ) {
    return null;
  }
  return url;
}

export function proxy(request: NextRequest) {
  const { headers, nextUrl, method } = request;
  const web = parseOrigin(
    process.env.WEB_ORIGIN ||
      `http://web.localhost:${process.env.PORT || 4311}`,
  );
  if (!web) return rejectApi(503);
  if (headers.get("host")?.toLowerCase() !== web.host) {
    return new Response(`请通过 ${web.origin} 访问 Everon 用户端。`, {
      status: 421,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const { pathname, search } = nextUrl;
  // Desktop computer use stays private to the desktop host; reject all
  // non-canonical cases before the /api prefix branch (including mixed case).
  if (
    /^\/api\/agent\/computer-use(?:\/|$)/i.test(pathname) &&
    (method !== "GET" ||
      pathname !== "/api/agent/computer-use/devices" ||
      search)
  )
    return rejectApi();
  if (pathname !== "/api" && !pathname.startsWith("/api/")) {
    return NextResponse.next();
  }

  // All existing API path parameters are identifiers. Keep encoded aliases,
  // device proofs and ambiguous first-hop requests off both transports.
  if (
    pathname.includes("%") ||
    headers.has("x-best-device-proof") ||
    headers.has("x-best-computer-id") ||
    headers.has("x-best-computer-key") ||
    /^\/api\/agent\/local-execution(?:\/|$)/i.test(pathname)
  )
    return rejectApi();
  const target = parseOrigin(
    process.env.API_BASE_URL || "http://127.0.0.1:4310",
  );
  if (!target) return rejectApi(503);
  const special = pluginApi(request, pathname + search, web, target);
  if (special) return special;

  // Device exchange and proof injection are private to the desktop host.
  if (
    /^\/api\/agent\/mcp(?:\/|$)/i.test(pathname) &&
    !/^\/api\/agent\/mcp\/(connections|approvals)(?:\/|$)/.test(pathname)
  ) {
    return rejectApi();
  }

  // The host always sends one canonical same-origin JSON POST. Never turn
  // a navigation, a cross-site write or a path alias into a lease request.
  const lease = /^\/api\/agent\/plugins\/(?:.*\/)?task-lease(?:\/|$)/i.test(
    pathname,
  );
  if (lease) {
    const match = /^\/api\/agent\/plugins\/([^/]+)\/task-lease$/.exec(pathname);
    const site = headers.get("sec-fetch-site");
    if (
      !match ||
      !pluginParamsSchema.safeParse({ installationId: match[1] }).success ||
      method !== "POST" ||
      search ||
      headers.get("origin") !== web.origin ||
      (site !== null && site !== "same-origin") ||
      headers.get("content-type") !== "application/json" ||
      headers.has("content-encoding") ||
      !headers.get("authorization")?.startsWith("Bearer ")
    )
      return rejectApi();
  }

  target.pathname = pathname;
  target.search = search;
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) {
    const origin = headers.get("origin");
    const site = headers.get("sec-fetch-site");
    if (origin !== null && origin !== web.origin) {
      return new Response("请求来源不匹配", { status: 403 });
    }
    // Next changes Host on external rewrites. Match Nest's Origin/Host
    // fallback only after verifying the exact public origin.
    if (lease || (origin && !site)) {
      const forwarded = new Headers(headers);
      if (origin && !site) forwarded.set("origin", target.origin);
      if (lease) {
        // Neither the current chat URL nor a login cookie belongs to a hold.
        forwarded.delete("referer");
        forwarded.delete("cookie");
      }
      return NextResponse.rewrite(target, { request: { headers: forwarded } });
    }
  }
  return NextResponse.rewrite(target);
}
