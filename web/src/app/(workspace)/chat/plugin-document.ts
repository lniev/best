import { parsePluginBinding } from "@best/contracts";

// Only audited, self-contained documents can run. Never use a redirecting
// iframe or a server-side proxy to discover whether a site is embeddable.
export function embedDigest(url: string, json: string | undefined) {
  if (!json) return null;
  try {
    const entries: unknown = JSON.parse(json);
    if (!entries || typeof entries !== "object" || Array.isArray(entries))
      return null;
    for (const [key, digest] of Object.entries(entries)) {
      if (
        key === url &&
        parsePluginBinding(key)?.url === key &&
        typeof digest === "string" &&
        /^[0-9a-f]{64}$/.test(digest)
      )
        return digest;
    }
  } catch {
    // Invalid deployment configuration never authorizes embedded content.
  }
  return null;
}

const maxBytes = 2 * 1024 * 1024;

export async function loadPluginDocument(
  url: string,
  digest: string,
  hostOrigin: string,
  signal: AbortSignal,
) {
  const response = await fetch(url, {
    signal,
    mode: "cors",
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "manual",
    cache: "no-store",
  });
  if (response.type !== "cors" || response.redirected || response.url !== url)
    return "blocked";
  if (response.status !== 200 || !response.body) return "failed";
  const { headers } = response;
  const ancestors = headers.get("content-security-policy");
  if (
    /^(deny|sameorigin)$/i.test(headers.get("x-frame-options") ?? "") ||
    /^frame-ancestors\s+'(none|self)';?$/i.test(ancestors ?? "")
  )
    return "denied";
  // Require explicit, CORS-visible consent. Do not silently strip a site's
  // resource restrictions by rehosting a document with an arbitrary CSP.
  if (
    ancestors !== "frame-ancestors " + hostOrigin ||
    headers.has("x-frame-options") ||
    !/^text\/html;\s*charset=utf-8$/i.test(headers.get("content-type") ?? "")
  )
    return "unsupported";

  const reader = response.body.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      void reader.cancel().catch(() => {});
      return "blocked";
    }
    parts.push(value);
  }
  const bytes = await new Blob(parts).arrayBuffer();
  signal.throwIfAborted();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const actual = Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  if (actual !== digest) return "blocked";
  return { html: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
}

export function createPluginFrame(doc: Document) {
  const frame = doc.createElement("iframe");
  frame.title = "独立应用";
  frame.referrerPolicy = "no-referrer";
  frame.sandbox.add("allow-scripts");
  frame.allow = [
    "camera",
    "microphone",
    "geolocation",
    "display-capture",
    "fullscreen",
    "clipboard-read",
    "clipboard-write",
    "payment",
    "usb",
    "serial",
    "hid",
    "bluetooth",
    "publickey-credentials-get",
    "publickey-credentials-create",
  ]
    .map((feature) => feature + " 'none'")
    .join("; ");
  return frame;
}

// A fixed, trusted parent enforces frame-src on the child's *own* navigation.
// srcdoc inherits the restrictions. The application is never in the parent's
// origin or markup. An inert base avoids leaking the current conversation URL.
const wrapper = `<!doctype html><base href="about:blank">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src 'none'; base-uri 'none'; form-action 'none'">
<style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><body>`;

export function mountPluginDocument(
  container: HTMLElement,
  html: string,
  signal: AbortSignal,
  report: (status: "blocked" | "failed" | "displayed") => void,
) {
  const shell = document.createElement("iframe");
  shell.title = "应用隔离容器";
  shell.referrerPolicy = "no-referrer";
  shell.style.cssText = "display:block;width:100%;height:100%;border:0";
  shell.srcdoc = wrapper;
  let frame: HTMLIFrameElement | undefined;
  signal.addEventListener("abort", () => shell.remove(), { once: true });
  shell.addEventListener(
    "load",
    () => {
      if (frame) return report("blocked");
      const doc = shell.contentDocument;
      if (!doc?.body || doc.baseURI !== "about:blank") return report("failed");
      doc.addEventListener("securitypolicyviolation", () => report("blocked"), {
        signal,
      });
      frame = createPluginFrame(doc);
      let displayed = false;
      frame.addEventListener(
        "load",
        () => {
          // Only describes container visibility. An unexpected second document
          // invalidates the view, even if its URL is opaque to the host.
          report(displayed ? "blocked" : "displayed");
          displayed = true;
        },
        { signal },
      );
      try {
        frame.srcdoc = html;
        doc.body.append(frame);
      } catch {
        report("failed");
      }
    },
    { signal },
  );
  container.append(shell);
  return () => frame?.focus();
}
