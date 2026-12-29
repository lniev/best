import { successResponseSchema } from "@best/contracts";
import { z, type ZodType } from "zod";
import { ApiError, HttpError } from "./api-error.js";

export type ResponseFormats = {
  text: string;
  blob: Blob;
  arrayBuffer: ArrayBuffer;
  stream: ReadableStream<Uint8Array> | null;
  void: undefined;
};

export type ResponseOptions = {
  responseType?: keyof ResponseFormats | "json" | "raw";
  responseSchemas?: Record<string, ZodType>;
  schema?: ZodType;
  returnResponse?: boolean;
};

const envelope = successResponseSchema(z.unknown());

async function readBody(response: Response, type: ResponseOptions["responseType"]) {
  // A streaming error body may never finish. Leave it untouched, even on HTTP errors.
  if (type === "stream") return response.ok ? response.body : undefined;
  if (response.ok) {
    switch (type) {
      case "text": return response.text();
      case "blob": return response.blob();
      case "arrayBuffer": return response.arrayBuffer();
      case "void": return undefined;
    }
  }

  const mime = response.headers.get("content-type")?.split(";")[0].trim() ?? "";
  const text = await response.text();
  if (!/[/+]json$/i.test(mime) && type !== "json" && type !== "raw") return text;
  try {
    const data: unknown = JSON.parse(text);
    return data;
  } catch {
    if (!response.ok) return text;
    throw new ApiError("parse", "响应不是有效的 JSON", response);
  }
}

export async function parseResponse(
  response: Response,
  method: string | undefined,
  { responseType, responseSchemas, schema, returnResponse }: ResponseOptions,
) {
  const empty = method?.toUpperCase() === "HEAD" || response.status === 204 || response.status === 205;
  const format = schema || returnResponse ? "json" : responseType;
  const body = empty ? undefined : await readBody(response, format);
  if (!response.ok) throw new HttpError(response, body);

  const standard = responseType !== "raw" && typeof body === "object" &&
    body !== null && "code" in body && ("message" in body || "requestId" in body);
  // Check the original wire code before a success-only schema can reject or transform it.
  if (standard && typeof body.code === "number" && body.code !== 0) {
    throw new ApiError("business", "业务请求失败", response, body);
  }

  const validator = schema ?? responseSchemas?.[response.status] ??
    responseSchemas?.["2XX"] ?? responseSchemas?.default;
  const invalid = () => new ApiError("validation", "响应格式不符合接口约定", response, body);
  if (responseSchemas && !validator) throw invalid();
  const unwrap = standard || schema !== undefined || returnResponse;

  let value = body;
  if (validator) {
    // A coercing schema must not turn invalid wire metadata into a success.
    if (unwrap && !envelope.safeParse(body).success) throw invalid();
    try {
      value = await validator.parseAsync(body);
    } catch {
      throw invalid();
    }
  }
  if (!unwrap) return value;
  const parsed = envelope.safeParse(value);
  if (!parsed.success) throw invalid();
  return returnResponse ? parsed.data : parsed.data.data;
}
