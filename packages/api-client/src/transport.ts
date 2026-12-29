import { SessionError, type AuthClient } from "@best/auth-client";
import { ApiError } from "./api-error.js";
import { parseResponse, type ResponseOptions } from "./response.js";

type Param = string | number | boolean | null | undefined;
type Params = URLSearchParams | Record<string, Param | readonly Param[]>;

export type ApiClientOptions = {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  auth?: Pick<AuthClient, "fetch" | "getSnapshot">;
};

export type TransportOptions = Omit<RequestInit, "body"> & {
  baseUrl?: string;
  timeoutMs?: number;
  auth?: boolean;
  /** Skip the auth adapter's 401 replay, including for requests without a body. */
  replay?: false;
  params?: Params;
  body?: BodyInit | object | number | boolean | null;
};

function withParams(path: string, params?: Params) {
  if (!params) return path;
  const query = params instanceof URLSearchParams ? params : new URLSearchParams();
  if (!(params instanceof URLSearchParams)) {
    for (const [key, values] of Object.entries(params)) {
      for (const value of Array.isArray(values) ? values : [values]) {
        if (value != null) query.append(key, String(value));
      }
    }
  }
  if (!query.size) return path;
  const hash = path.indexOf("#");
  const url = hash < 0 ? path : path.slice(0, hash);
  const fragment = hash < 0 ? "" : path.slice(hash);
  return `${url}${url.includes("?") ? "&" : "?"}${query}${fragment}`;
}

function isBufferView(value: unknown): value is ArrayBufferView<ArrayBuffer> {
  return ArrayBuffer.isView(value) && value.buffer instanceof ArrayBuffer;
}

function encodeBody(body: TransportOptions["body"], headers: Headers) {
  if (body instanceof FormData) {
    headers.delete("content-type"); // Fetch must supply the matching multipart boundary.
    return body;
  }
  if (body == null || typeof body === "string" || body instanceof Blob ||
    body instanceof URLSearchParams || body instanceof ArrayBuffer ||
    isBufferView(body) || body instanceof ReadableStream) return body;
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return JSON.stringify(body);
}

function isBusinessPath(path: string) {
  if (!/^\/api(?:\/|$)/.test(path)) return false;
  const route = path.slice(5).replace(/^\/+/, "").split("/")[0];
  return route.toLowerCase() !== "auth" && !route.includes("%") && !/%(?:2f|5c|25)/i.test(path);
}

function resolveTarget(path: string, baseUrl: string | undefined, config: ApiClientOptions) {
  const browser = typeof window !== "undefined" ? window.location : undefined;
  const base = baseUrl || browser?.href || config.baseUrl;
  const url = base ? new URL(path, base) : URL.parse(path);
  if (!url) {
    // SSR can delegate relative paths to a custom fetch. Never pass an ambiguous
    // authority such as "//host" or a backslash variant to a second URL parser.
    if (/^(?:\/\/|[a-z][a-z0-9+.-]*:)/i.test(path.trimStart()) || /[\\\t\r\n]/.test(path)) {
      throw new ApiError("network", "请求地址无效");
    }
    return { url: path, external: false, business: false };
  }
  if (url.username || url.password || !/^https?:$/.test(url.protocol)) {
    throw new ApiError("network", "请求地址无效");
  }
  // A per-call baseUrl may resolve a path, but cannot change the trusted origin.
  const trusted = browser?.origin ?? (config.baseUrl && new URL(config.baseUrl).origin);
  const external = url.origin !== trusted;
  return { url, external, business: !!browser && !external && isBusinessPath(url.pathname) };
}

export function sendRequest(
  config: ApiClientOptions, path: string, options: TransportOptions, raw: true,
): Promise<Response>;
export function sendRequest(
  config: ApiClientOptions, path: string, options: TransportOptions & ResponseOptions,
): Promise<unknown>;
export async function sendRequest(
  config: ApiClientOptions,
  path: string,
  {
    baseUrl = config.baseUrl,
    timeoutMs = 30_000,
    auth = true,
    replay,
    params,
    body,
    headers,
    signal,
    responseSchemas,
    schema,
    responseType,
    returnResponse,
    ...init
  }: TransportOptions & ResponseOptions,
  raw = false,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response | undefined;
  try {
    combined.throwIfAborted();
    const { url, external, business } = resolveTarget(withParams(path, params), baseUrl, config);
    const requestHeaders = new Headers(headers);
    const sensitive = body != null || headers != null || !!config.fetch || init.credentials === "include" ||
      !!params || (url instanceof URL && !!url.search);
    if (external && (sensitive || !/^(GET|HEAD)$/i.test(init.method ?? "GET"))) {
      throw new ApiError("network", "不允许向外部地址发送此请求");
    }
    const client = auth && business ? config.auth : undefined;
    const transport = client?.fetch ?? config.fetch ?? globalThis.fetch;
    const once = raw || replay === false || responseType === "stream" || body instanceof ReadableStream;
    response = await transport(url, {
      ...init,
      ...(external && { credentials: "omit", referrerPolicy: "no-referrer" }),
      ...((sensitive || client) && { redirect: "error" }),
      ...(client && once && { replay: false }),
      ...(body instanceof ReadableStream && { duplex: "half" }),
      headers: requestHeaders,
      body: encodeBody(body, requestHeaders),
      signal: combined,
    });
    combined.throwIfAborted();
    if (raw) return response;
    const session = client?.getSnapshot();
    const result = await parseResponse(response, init.method, {
      responseSchemas, schema, responseType, returnResponse,
    });
    combined.throwIfAborted();
    // Async Zod transforms may finish after the old response body was fully read.
    if (session?.user && client?.getSnapshot() !== session) {
      throw new ApiError("abort", "会话已变更", response);
    }
    return result;
  } catch (error) {
    if (error instanceof SessionError) throw error;
    if (combined.aborted && timeout.aborted && combined.reason === timeout.reason) {
      throw new ApiError("timeout", "请求超时", response);
    }
    if (combined.aborted || (error instanceof Error && error.name === "AbortError")) {
      throw new ApiError("abort", "请求已取消", response);
    }
    if (error instanceof ApiError) throw error;
    throw new ApiError("network", "网络请求失败", response);
  }
}
