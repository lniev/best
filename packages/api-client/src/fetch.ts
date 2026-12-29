import type { SuccessResponse } from "@best/contracts";
import type { ZodType } from "zod";
import type { ResponseFormats, ResponseOptions } from "./response.js";
import { sendRequest, type ApiClientOptions, type TransportOptions } from "./transport.js";

export type RequestOptions<T = unknown> = TransportOptions & {
  /** Validate the full success response before returning its data. */
  schema?: ZodType<SuccessResponse<T>>;
  returnResponse?: boolean;
  responseType?: "json";
};

type FormatOptions<F extends keyof ResponseFormats | "raw"> = TransportOptions & {
  responseType: F;
  returnResponse?: false;
  schema?: never;
};

// Generated functions and hooks always expose one shape for each query key.
export type FetchOptions = TransportOptions &
  Pick<ResponseOptions, "responseSchemas" | "responseType">;
export type ApiFetch = <T>(path: string, options?: FetchOptions) => Promise<T>;

export type ApiClient = ReturnType<typeof createApiClient>;

export function createApiClient({ baseUrl, auth, fetch }: ApiClientOptions = {}) {
  const config = { baseUrl, auth, fetch };

  function request<F extends keyof ResponseFormats>(
    path: string,
    options: FormatOptions<F>,
  ): Promise<ResponseFormats[F]>;
  function request<T>(
    path: string,
    options: RequestOptions<T> & { returnResponse: true },
  ): Promise<SuccessResponse<T>>;
  function request<T>(
    path: string,
    options?: (RequestOptions<T> & { returnResponse?: false }) | FormatOptions<"raw">,
  ): Promise<T>;
  function request<T>(
    path: string,
    options: RequestOptions<T>,
  ): Promise<T | SuccessResponse<T>>;
  function request(path: string, options: TransportOptions & ResponseOptions = {}) {
    return sendRequest(config, path, options);
  }

  function apiFetch<T>(path: string, options?: FetchOptions): Promise<T>;
  function apiFetch(path: string, options: FetchOptions = {}) {
    return sendRequest(config, path, { ...options, schema: undefined, returnResponse: false });
  }

  function raw(path: string, options: TransportOptions = {}): Promise<Response> {
    return sendRequest(config, path, options, true);
  }

  return { request, apiFetch, raw };
}
