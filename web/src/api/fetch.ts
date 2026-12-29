import { createApiClient, type ApiClient, type TransportOptions } from "@best/api-client";
import { getBrowserClients } from "@/lib/clients";

export {
  ApiError,
  HttpError,
  type ApiErrorKind,
  type FetchOptions,
  type RequestOptions,
} from "@best/api-client";

function getApiClient() {
  return createApiClient({
    auth: getBrowserClients()?.auth,
    baseUrl: (typeof window === "undefined" && process.env.API_BASE_URL) ||
      process.env.NEXT_PUBLIC_API_BASE_URL,
  });
}

// Forward all options unchanged and keep the shared request overloads.
export const request = ((path: string, options?: TransportOptions) =>
  getApiClient().request(path, options)) as ApiClient["request"];

export const apiFetch: ApiClient["apiFetch"] = (path, options) =>
  getApiClient().apiFetch(path, options);

export const raw: ApiClient["raw"] = (path, options) =>
  getApiClient().raw(path, options);
