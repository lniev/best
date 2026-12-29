// Database calls may outlive cancellation. Do not resume the graph with
// their late results, and do not leave an unhandled rejection behind.
export async function waitForOperation<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let cancel!: () => void;
  try {
    const value = await new Promise<T>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener('abort', cancel, { once: true });
      void run().then(resolve, reject);
    });
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
