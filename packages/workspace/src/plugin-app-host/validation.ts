import {
  findPluginPackageEntry,
  pluginAppApprovalSchema,
  pluginReadLinkSchema,
  pluginReadPackageSummary,
  successResponseSchema,
  validatePluginPackage,
  type PluginAppFields,
  type PluginResources,
} from "@best/contracts";
import { z } from "zod";
import { check } from "./stream";

const fields = pluginAppApprovalSchema.shape;
export const toolSchema = z.strictObject({
  link: pluginReadLinkSchema,
  connectionId: fields.connectionId,
  serviceId: fields.serviceId,
  name: fields.name,
  service: fields.service,
  origin: fields.origin,
  hasCredential: fields.hasCredential,
});
export function match(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) => Object.hasOwn(b, k) && match(Reflect.get(a, k), Reflect.get(b, k)),
    )
  );
}

// Refuse to forward values that were not part of the presented closed form.
// The server still validates the full compiled tool definition independently.
type Field = NonNullable<PluginAppFields["properties"]>[string];
export function accepts(field: Field, value: unknown): boolean {
  switch (field.type) {
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value))
        return false;
      const props = field.properties ?? {};
      return (
        (field.required ?? []).every((k) => Object.hasOwn(value, k)) &&
        Object.entries(value).every(
          ([k, item]) => Object.hasOwn(props, k) && accepts(props[k], item),
        )
      );
    }
    case "array":
      return (
        Array.isArray(value) &&
        value.length >= (field.minItems ?? 0) &&
        value.length <= (field.maxItems ?? 256) &&
        value.every((item) => accepts(field.items, item))
      );
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return (
        typeof value === "string" &&
        value.length >= (field.minLength ?? 0) &&
        value.length <= (field.maxLength ?? 8192) &&
        (!field.enum || field.enum.includes(value)) &&
        (!field.format || z.iso.datetime().safeParse(value).success)
      );
    default:
      return (
        typeof value === "number" &&
        (field.type === "number" || Number.isSafeInteger(value)) &&
        value >= (field.minimum ?? -Infinity) &&
        value <= (field.maximum ?? Infinity)
      );
  }
}

export async function verifyFiles(resources: PluginResources) {
  const preview = await validatePluginPackage(
    resources.files.map(({ path, base64 }) => {
      const raw = atob(base64);
      check(btoa(raw) === base64);
      return {
        path,
        kind: "file" as const,
        bytes: Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      };
    }),
    resources.packageDigest,
  );
  const summary = pluginReadPackageSummary(preview);
  check(
    preview.installable &&
      findPluginPackageEntry(preview, resources.viewId) &&
      summary.sidebarView === resources.viewId &&
      summary.readDeclaration,
  );
  return summary.readDeclaration;
}

export function discard(body: ReadableStream<Uint8Array> | null) {
  if (body && !body.locked) void body.cancel().catch(() => {});
}

export async function readJSON<T>(
  res: Response,
  schema: z.ZodType<T>,
  limit: number,
  signal: AbortSignal,
): Promise<T> {
  const reader = res.body!.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let text = "",
      length = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      length += value.byteLength;
      check(length <= limit);
      text += decoder.decode(value, { stream: true });
    }
    const result = successResponseSchema(schema)
      .strict()
      .parse(JSON.parse(text + decoder.decode()));
    check(result.requestId === res.headers.get("x-request-id"));
    return result.data;
  } catch {
    cancel();
    throw new Error("Invalid application reply");
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
