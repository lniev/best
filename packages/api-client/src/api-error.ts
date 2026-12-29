import { errorResponseSchema, type FieldError } from "@best/contracts";
import { z } from "zod";

export type ApiErrorKind =
  | "http"
  | "business"
  | "validation"
  | "parse"
  | "network"
  | "timeout"
  | "abort";

// Servers may introduce new codes before the shared enum is updated.
const detailsSchema = z.object({
  code: z.int().optional().catch(undefined),
  message: errorResponseSchema.shape.message.optional().catch(undefined),
  requestId: errorResponseSchema.shape.requestId.optional().catch(undefined),
  errors: errorResponseSchema.shape.errors.catch(undefined),
});

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly status: number;
  readonly code?: number;
  readonly requestId?: string;
  readonly errors?: FieldError[];
  readonly data: unknown;

  constructor(kind: ApiErrorKind, message: string, response?: Response, data?: unknown) {
    const details = detailsSchema.safeParse(data).data;
    const serverError = kind === "http" || kind === "business";
    super((serverError && details?.message) || message);
    this.name = kind === "abort" ? "AbortError" : "ApiError";
    this.kind = kind;
    this.status = response?.status ?? 0;
    this.requestId = details?.requestId ?? response?.headers.get("x-request-id") ?? undefined;
    if (serverError) {
      this.code = details?.code;
      this.errors = details?.errors;
      this.data = data;
    }
  }
}

export class HttpError extends ApiError {
  constructor(response: Response, data: unknown) {
    super("http", `HTTP ${response.status} ${response.statusText}`.trim(), response, data);
    this.name = "HttpError";
  }
}
