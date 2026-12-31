import type { ChatLinkResult, LocalAgentBridge } from "@best/desktop-sdk";

export { formatBytesOneDecimal } from "@best/workspace/file-kind";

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
