import type { ChatLinkResult, LocalAgentBridge } from "@best/desktop-sdk";

// Orca 1.4.214 · shared/text/format-bytes.ts · MIT · desktop/third-party/orca-LICENSE.txt
/** One-decimal size, e.g. "512 B", "1.5 KB", "12.3 MB", "1.5 GB". */
export function formatBytesOneDecimal(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  // Why: pick the unit from the printed KB so 1048575 bytes reads "1.0 MB", not "1024.0 KB".
  const kilobytes = Math.round((bytes / 1024) * 10) / 10;
  return kilobytes < 1024
    ? `${kilobytes.toFixed(1)} KB`
    : formatMegabytesOrLarger(bytes);
}

function formatMegabytesOrLarger(bytes: number): string {
  const megabytes = (bytes / 1024 ** 2).toFixed(1);
  if (Number(megabytes) < 1024) return megabytes + " MB";
  const gigabytes = (bytes / 1024 ** 3).toFixed(1);
  return Number(gigabytes) < 1024
    ? gigabytes + " GB"
    : (bytes / 1024 ** 4).toFixed(1) + " TB";
}

// Inspired by Orca's native-chat-file-link-existence.ts. A view shares
// in-flight lookups, but never caches the ability to open a particular file.
type Result = ChatLinkResult | undefined;
export function chatLinkPreviews(
  bridge: Pick<LocalAgentBridge, "chatLink">,
  projectId: string,
  version?: string,
) {
  const cache = new Map<string, Promise<Result>>();
  const waiting: Array<() => void> = [];
  let running = 0;
  let stopped = false;
  function pump() {
    while (running < 4 && waiting.length) waiting.shift()!();
  }
  function inspect(href: string) {
    const hit = cache.get(href);
    if (hit) return hit;
    if (stopped || waiting.length >= 128) return Promise.resolve(undefined);
    const result = new Promise<Result>((resolve) => {
      waiting.push(() => {
        if (stopped) return resolve(undefined);
        running++;
        bridge
          .chatLink({ op: "inspect", projectId, href })
          .then(
            (value) => resolve(stopped ? undefined : value),
            () => {
              cache.delete(href);
              resolve(undefined);
            },
          )
          .finally(() => {
            running--;
            pump();
          });
      });
    });
    if (cache.size >= 96) cache.delete(cache.keys().next().value!);
    cache.set(href, result);
    pump();
    return result;
  }
  return {
    version,
    inspect,
    connect() {
      stopped = false;
      return () => {
        stopped = true;
        cache.clear();
        pump();
      };
    },
  };
}
