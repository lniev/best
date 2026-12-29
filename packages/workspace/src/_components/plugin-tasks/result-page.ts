import type { PluginTaskResultPage } from "@best/contracts";
import { actionError, type Actions } from "./task-display";

export type Page =
  { data: PluginTaskResultPage } | { error: string; retry: boolean };

// A binding can disappear between the host authorizing a read and delivery.
export async function readPage(
  actions: Pick<Actions, "readResult">,
  taskId: string,
  cursor: string | undefined,
  signal: AbortSignal,
  publish: (page: Page) => void,
) {
  if (signal.aborted) return;
  let page: Page;
  try {
    const data = await actions.readResult(
      { taskId, ...(cursor ? { cursor } : {}) },
      signal,
    );
    page = { data };
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
    page = {
      error: actionError(error),
      retry:
        code === "INVALID_REQUEST" ||
        code === "NOT_READY" ||
        code === "TIMEOUT",
    };
  }
  if (!signal.aborted) publish(page);
}
