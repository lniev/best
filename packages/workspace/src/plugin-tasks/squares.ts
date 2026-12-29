import { PLUGIN_SDK_LIMITS } from "@best/contracts";
import { TaskError, type Squares } from "./types";

// Explicit opt-in only. A checkpoint follows actual calculations, never a clock.
export function createSquaresAdapter({
  batchSize = 128,
  confirmAfter,
}: { batchSize?: number; confirmAfter?: number } = {}): Squares {
  function valid(n: number) {
    return Number.isSafeInteger(n) && n > 0 && n <= PLUGIN_SDK_LIMITS.count;
  }
  if (!valid(batchSize) || (confirmAfter !== undefined && !valid(confirmAfter)))
    throw new TaskError("INVALID_REQUEST");
  return async (count, { checkpoint, signal, confirm, check }) => {
    if (!valid(count)) throw new TaskError("INVALID_REQUEST");
    const items: Awaited<ReturnType<Squares>> = [];
    while (items.length < count) {
      signal.throwIfAborted();
      if (items.length === confirmAfter && !(await confirm()))
        throw new TaskError("DENIED");
      // Yield before each bounded batch so cancellation can be delivered.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
      check?.();
      const end = Math.min(
        count,
        items.length + batchSize,
        confirmAfter && items.length < confirmAfter ? confirmAfter : count,
      );
      for (let index = items.length + 1; index <= end; index++)
        items.push({ index, square: index ** 2 });
      await checkpoint(items.length, count);
    }
    return items;
  };
}
