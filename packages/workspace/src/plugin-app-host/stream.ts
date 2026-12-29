import { pluginParamsSchema } from "@best/contracts";
import { z } from "zod";

const id = pluginParamsSchema.shape.installationId;
const frameSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("resource"), step: id, closeKey: id }),
  z.strictObject({ kind: z.literal("display"), challenge: id }),
  z.strictObject({ kind: z.literal("ready"), step: id }),
  z.strictObject({ kind: z.literal("confirm"), request: id, challenge: id }),
]);
type Frame = z.infer<typeof frameSchema>;
type Kind = Frame["kind"];
type Pending = {
  kind: Kind;
  resolve: (frame: Frame) => void;
  reject: () => void;
};

export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Application read unavailable");
}

// App11 frames contain only fixed ASCII tags and UUIDs. Keep at most one
// incomplete line and accept a frame only for an already armed operation.
export function controlStream(
  failed: () => void,
  receivedKey?: (key: string) => void,
) {
  let pending: Pending | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let closed = false;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  const used = new Set<string>();
  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(heartbeat);
    pending?.reject();
    pending = undefined;
    used.clear();
    const active = reader;
    reader = undefined;
    if (active) void active.cancel().catch(() => {});
  }
  function receive(line: string) {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    clearTimeout(heartbeat);
    heartbeat = setTimeout(failed, 12_000);
    if (line === "") return;
    const raw: unknown = JSON.parse(line);
    check(JSON.stringify(raw) === line);
    const frame = frameSchema.parse(raw);
    check(pending && pending.kind === frame.kind);
    for (const value of "step" in frame
      ? frame.kind === "resource"
        ? [frame.step, frame.closeKey]
        : [frame.step]
      : [frame.challenge]) {
      check(!used.has(value));
      used.add(value);
    }
    if (frame.kind === "resource") receivedKey?.(frame.closeKey);
    const waiter = pending;
    pending = undefined;
    waiter.resolve(frame);
  }
  async function pump(input: ReadableStreamDefaultReader<Uint8Array>) {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let line = "";
    try {
      while (!closed) {
        const { value, done } = await input.read();
        if (closed) return;
        check(!done && value.byteLength <= 16_384);
        for (const part of decoder
          .decode(value, { stream: true })
          .split(/(?<=\n)/)) {
          line += part;
          check(line.length <= 512);
          if (line.endsWith("\n")) {
            receive(line.slice(0, -1));
            line = "";
          }
        }
      }
    } catch {
      if (!closed) failed();
    } finally {
      input.releaseLock();
    }
  }
  return {
    start(body: ReadableStream<Uint8Array>) {
      check(!closed && !reader && pending?.kind === "resource");
      reader = body.getReader();
      void pump(reader);
    },
    next<K extends Kind>(kind: K): Promise<Extract<Frame, { kind: K }>> {
      check(!closed && !pending);
      return new Promise((resolve, reject) => {
        pending = {
          kind,
          resolve: (frame) => resolve(frame as Extract<Frame, { kind: K }>),
          reject: () => reject(new Error("Application stream closed")),
        };
      });
    },
    stop,
  };
}
