import {
  findPluginPackageEntry,
  parsePluginPage,
  pluginResourcesSchema,
  validatePluginPackage,
  type PluginPageAsset,
  type PluginResources,
} from "@best/contracts";
import { issueChannel } from "../plugin-channel";
import { rendererSource } from "./renderer-source";
import { workerSource } from "./worker-source";

export {
  bindPluginChannel,
  type Session,
  type ViewHost,
} from "../plugin-channel";
export {
  createPluginLink,
  pluginOfferTag,
  readPluginOffer,
  type Link,
} from "../plugin-channel/link";

export type PackageTarget = Readonly<Omit<PluginResources, "files">>;
export type PluginRuntimeDocument = Readonly<{
  instanceId: string;
  html: string;
  desktopPolicy: string;
  sdk?: true;
}>;

export const PLUGIN_RUNTIME_TIMEOUT_MS = 10_000;
const statuses = [
  "ready",
  "blocked",
  "failed",
  "timeout",
  "unsupported",
] as const;
export type PluginRuntimeStatus = (typeof statuses)[number];

function prefix(instanceId: string) {
  return "best-package:" + instanceId + ":";
}

// Only a status decoder. Callers must also verify the sending frame/view,
// current login, target and lease. No payload can grant or renew access.
export function readPluginRuntimeStatus(
  instanceId: string,
  data: unknown,
): PluginRuntimeStatus | null {
  if (typeof data !== "string" || !/^[a-f0-9]{32}$/.test(instanceId))
    return null;
  return (
    statuses.find((status) => data === prefix(instanceId) + status) ?? null
  );
}

function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function decode(value: string) {
  const raw = atob(value);
  if (btoa(raw) !== value) throw new Error();
  return Uint8Array.from(raw, (char) => char.charCodeAt(0));
}

async function project(
  target: PackageTarget,
  resources: unknown,
  signal: AbortSignal,
) {
  const data = pluginResourcesSchema.parse(resources);
  function verifyBinding() {
    if (
      target.userId !== data.userId ||
      target.installationId !== data.installationId ||
      target.version !== data.version ||
      target.revisionId !== data.revisionId ||
      target.viewId !== data.viewId ||
      target.packageDigest !== data.packageDigest
    )
      throw new Error();
  }
  verifyBinding();

  const pack = await validatePluginPackage(
    data.files.map(({ path, base64 }) => ({
      kind: "file",
      path,
      bytes: decode(base64),
    })),
    data.packageDigest,
  );
  signal.throwIfAborted();
  verifyBinding();
  const entry = findPluginPackageEntry(pack, data.viewId);
  if (!pack.installable || !entry) throw new Error();
  const files = new Map(pack.files.map((file) => [file.path, file]));
  function read(path: string, role: "page" | "script" | "style" | "image") {
    const file = files.get(path);
    if (file?.role !== role) throw new Error();
    return file.bytes;
  }
  const page = parsePluginPage(entry.path, read(entry.path, "page"));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const text = (role: "style" | "script") => (asset: PluginPageAsset) =>
    "text" in asset ? asset.text : decoder.decode(read(asset.path, role));
  const images = page.images.map((path) => {
    read(path, "image");
    const file = data.files.find((item) => item.path === path);
    if (!file) throw new Error();
    return [path, "data:image/png;base64," + file.base64];
  });
  return {
    permissions: pack.sdk?.views.includes(data.viewId)
      ? pack.manifest.permissions
      : undefined,
    nodes: page.nodes,
    styles: page.styles.map(text("style")),
    scripts: page.scripts.map(text("script")),
    images,
  };
}

// This document is only for an opaque sandbox. Never serve it from the
// application origin or use it as the host's own HTML.
export async function createPluginRuntime({
  target,
  resources,
  signal,
}: {
  target: PackageTarget;
  resources: unknown;
  signal: AbortSignal;
}): Promise<PluginRuntimeDocument> {
  signal.throwIfAborted();
  try {
    const binding = { ...target };
    const { permissions, ...page } = await project(target, resources, signal);
    const sdk = permissions ? { sdk: true as const } : {};
    signal.throwIfAborted();
    const instanceId = randomId();
    const nonce = randomId();
    const policy = [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "connect-src 'none'",
      "object-src 'none'",
      "frame-src 'none'",
      "script-src 'nonce-" + nonce + "'",
      "style-src 'nonce-" + nonce + "'",
      "worker-src blob:",
      "img-src data:",
    ].join("; ");
    // JSON is an inert data block. Even end tags inside JS strings, comments
    // and decoded text must never reach the HTML tokenizer as markup.
    const payload = JSON.stringify({
      ...page,
      ...sdk,
      workerSource,
      prefix: prefix(instanceId),
    }).replaceAll("<", "\\u003c");
    const html =
      '<!doctype html><html><head><meta charset="utf-8">' +
      '<meta name="referrer" content="no-referrer">' +
      '<meta http-equiv="Content-Security-Policy" content="' +
      policy +
      '">' +
      "<title></title></head><body>" +
      '<script type="application/json">' +
      payload +
      "</script>" +
      '<script nonce="' +
      nonce +
      '">' +
      rendererSource +
      "</script></body></html>";
    const runtime = Object.freeze({
      ...sdk,
      instanceId,
      html,
      desktopPolicy: "sandbox allow-scripts; frame-ancestors 'none'; " + policy,
    });
    if (permissions) issueChannel(runtime, binding, permissions, signal);
    return runtime;
  } catch {
    signal.throwIfAborted();
    throw new Error("插件资源或授权校验失败");
  }
}
