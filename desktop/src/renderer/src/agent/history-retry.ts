import { HISTORY_BUSY } from "../../../shared/local-profile";

// contextBridge preserves Error.message but not custom error prototypes.
export function historyBusy(error: unknown) {
  return error instanceof Error && error.message.replace(/^Error: /, "") === HISTORY_BUSY;
}

export function historyRetryDelay(attempt: number) {
  return 1500 * 2 ** Math.min(attempt, 3);
}
