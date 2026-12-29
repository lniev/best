import type { ProjectFileAccess } from "../../session";

// The desktop bridge has no AbortSignal parameter. Stop waiting immediately
// on abort and also close a late success that raced the first close request.
export function projectFileTurn(
  access: ProjectFileAccess,
  userId: number,
  deviceId: string,
  signal: AbortSignal,
) {
  let closing: Promise<boolean> | undefined;
  let opened = false;
  async function disconnect() {
    try {
      await access.request({ op: "close", deviceId });
      return true;
    } catch {
      return false;
    }
  }
  function close() {
    if (!opened) return Promise.resolve(true);
    signal.removeEventListener("abort", close);
    return (closing ??= disconnect());
  }
  async function open(conversationId: string) {
    signal.throwIfAborted();
    opened = true;
    signal.addEventListener("abort", close, { once: true });
    let abort: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      const connected = access.request({
        op: "open",
        userId,
        projectId: access.projectId,
        conversationId,
        deviceId,
      }).then(() => {
        if (signal.aborted) void disconnect();
      });
      await Promise.race([connected, cancelled]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", abort!);
    }
  }
  return { open, close };
}
