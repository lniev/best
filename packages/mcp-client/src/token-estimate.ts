import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';

export type McpTokenTool = Readonly<{
  name: string;
  description?: string;
  inputSchema: unknown;
}>;
type Entry = { resolve: (count: number | undefined) => void; timer: NodeJS.Timeout };
type Job = { resolve: (count: number | undefined) => void; key: string; text: string };

const MAX_BYTES = 512 * 1024;
const MAX_TOOLS = 256;
const MAX_CACHE = 128;
const MAX_CONCURRENT = 8;
const MAX_INFLIGHT = 128;
const IDLE_MS = 45_000;
const TIMEOUT_MS = 7000;

export function createMcpTokenEstimator(workerPath: string | URL) {
  let worker: Worker | undefined;
  let idle: NodeJS.Timeout | undefined;
  let nextId = 1;
  let active = 0;
  const queue: Job[] = [];
  const pending = new Map<number, Entry>();
  const cache = new Map<string, number>();
  const inflight = new Map<string, Promise<number | undefined>>();

  const clearIdle = () => {
    if (idle !== undefined) clearTimeout(idle);
    idle = undefined;
  };

  const release = (w: Worker) => {
    w.removeAllListeners();
    w.on('error', () => undefined);
    void w.terminate().catch(() => undefined);
  };

  const scheduleIdle = () => {
    if (worker === undefined || pending.size > 0 || queue.length > 0) return;
    clearIdle();
    idle = setTimeout(() => {
      idle = undefined;
      if (pending.size === 0 && queue.length === 0 && worker !== undefined) {
        const w = worker;
        worker = undefined;
        release(w);
      }
    }, IDLE_MS);
    idle.unref?.();
    worker.unref();
  };

  const store = (key: string, count: number) => {
    cache.delete(key);
    cache.set(key, count);
    if (cache.size > MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  const round = () => {
    while (active < MAX_CONCURRENT && queue.length > 0) {
      const job = queue.shift();
      if (job === undefined) break;
      active += 1;
      dispatch(job);
    }
  };

  const finish = (id: number, count: number | undefined) => {
    const entry = pending.get(id);
    if (entry === undefined) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    active = Math.max(0, active - 1);
    entry.resolve(count);
  };

  const stop = () => {
    const w = worker;
    worker = undefined;
    clearIdle();
    if (w !== undefined) release(w);
    for (const id of pending.keys()) finish(id, undefined);
    const rest = queue.splice(0);
    for (const job of rest) {
      inflight.delete(job.key);
      job.resolve(undefined);
    }
  };

  const startWorker = () => {
    clearIdle();
    const w = new Worker(workerPath);
    worker = w;
    w.on('message', (msg: unknown) => {
      if (worker !== w) return;
      if (typeof msg !== 'object' || msg === null) return;
      const { id, count } = msg as { id?: unknown; count?: unknown };
      if (typeof id !== 'number' || !Number.isInteger(id)) return;
      const ok =
        typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : undefined;
      finish(id, ok);
      round();
      scheduleIdle();
    });
    w.on('error', () => {
      if (worker === w) stop();
    });
    w.on('exit', () => {
      if (worker === w) stop();
    });
  };

  const dispatch = (job: Job) => {
    let w: Worker;
    try {
      if (worker === undefined) startWorker();
      w = worker as Worker;
    } catch {
      active = Math.max(0, active - 1);
      inflight.delete(job.key);
      job.resolve(undefined);
      round();
      return;
    }
    clearIdle();
    w.ref();
    const id = nextId++;
    const timer = setTimeout(() => {
      if (worker === w) stop();
    }, TIMEOUT_MS);
    timer.unref?.();
    pending.set(id, {
      resolve: (count) => {
        if (count !== undefined) store(job.key, count);
        job.resolve(count);
      },
      timer,
    });
    try {
      w.postMessage({ id, text: job.text });
    } catch {
      if (worker === w) stop();
    }
  };

  const enqueue = (key: string, text: string): Promise<number | undefined> => {
    const promise = new Promise<number | undefined>((resolve) => {
      queue.push({ resolve, key, text });
    });
    inflight.set(key, promise);
    void promise.then(() => {
      if (inflight.get(key) === promise) inflight.delete(key);
    });
    round();
    return promise;
  };

  return {
    estimate(tools: readonly McpTokenTool[]): Promise<number | undefined> {
      if (!Array.isArray(tools)) return Promise.resolve(undefined);
      if (tools.length === 0) return Promise.resolve(0);
      if (tools.length > MAX_TOOLS) return Promise.resolve(undefined);
      for (const tool of tools) {
        if (typeof tool !== 'object' || tool === null) return Promise.resolve(undefined);
        if (typeof tool.name !== 'string' || tool.name.length === 0)
          return Promise.resolve(undefined);
        if (tool.description !== undefined && typeof tool.description !== 'string')
          return Promise.resolve(undefined);
        const schema = tool.inputSchema;
        if (typeof schema !== 'object' || schema === null || Array.isArray(schema))
          return Promise.resolve(undefined);
      }
      let text: string;
      try {
        text = JSON.stringify(
          tools.map(({ name, description, inputSchema }) => ({
            name,
            ...(description !== undefined && { description }),
            inputSchema,
          })),
        );
      } catch {
        return Promise.resolve(undefined);
      }
      if (typeof text !== 'string') return Promise.resolve(undefined);
      if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return Promise.resolve(undefined);
      const key = createHash('sha256').update(text).digest('hex');
      const hit = cache.get(key);
      if (hit !== undefined) {
        store(key, hit);
        return Promise.resolve(hit);
      }
      const existing = inflight.get(key);
      if (existing !== undefined) return existing;
      if (inflight.size >= MAX_INFLIGHT) return Promise.resolve(undefined);
      return enqueue(key, text);
    },
    clear(): void {
      stop();
      cache.clear();
      inflight.clear();
    },
  };
}

let shared: ReturnType<typeof createMcpTokenEstimator> | undefined;

export async function estimateMcpTokens(
  tools: readonly McpTokenTool[],
): Promise<number | undefined> {
  if (!shared) shared = createMcpTokenEstimator(new URL('./token-worker.js', import.meta.url));
  return shared.estimate(tools);
}
