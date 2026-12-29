import { pluginSdkIdSchema } from "@best/contracts";
import { z } from "zod";
import { check, type Protection } from "./protection";

const action = z.union([
  z.strictObject({
    kind: z.enum(["stop", "clear"]),
    taskId: pluginSdkIdSchema,
  }),
  z.strictObject({
    kind: z.literal("decide"),
    taskId: pluginSdkIdSchema,
    promptId: pluginSdkIdSchema,
    allow: z.boolean(),
  }),
]);
export type WebTaskCommand = z.infer<typeof action>;
export type CommandHost = {
  command(action: WebTaskCommand, signal: AbortSignal): Promise<void>;
  settled(): Promise<void>;
};

const id = z.uuidv4();
const envelope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("hello"), id }),
  z.strictObject({ kind: z.literal("challenge"), id, nonce: id }),
  z.strictObject({ kind: z.literal("command"), id, nonce: id, action }),
  z.strictObject({ kind: z.literal("reply"), id, nonce: id, ok: z.boolean() }),
]);
type Envelope = z.infer<typeof envelope>;
type Pending = {
  action: WebTaskCommand;
  nonce?: string;
  finish: (ok: boolean) => void;
};

// Only short, encrypted control requests. The owner consumes a one-time
// challenge and the host still verifies its own user approval and permissions.
export function channel(
  device: string,
  keys: Protection,
  signal: AbortSignal,
  current: () => unknown,
  host: () => CommandHost | undefined,
) {
  const bus = new BroadcastChannel("best:web:tasks:" + device);
  const listeners = new Set<() => void>();
  const requests = new Map<string, Pending>();
  const offers = new Map<string, { nonce: string; expires: number }>();

  function watch(changed: () => void) {
    listeners.add(changed);
    return () => {
      listeners.delete(changed);
    };
  }
  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* Observers cannot roll back a commit. */
      }
    }
  }
  function changed() {
    if (signal.aborted) return;
    try {
      bus.postMessage("changed");
    } catch {
      /* A lost wakeup never grants access. */
    }
    notify();
  }

  async function send(message: Envelope) {
    const packet = await keys.bus.seal("control", message);
    check(current());
    if (message.kind === "command") check(requests.has(message.id));
    bus.postMessage(packet);
  }

  async function receive(data: unknown) {
    if (!current()) return;
    if (data === "changed") return notify();
    const message = envelope.parse(await keys.bus.open("control", data));
    if (!current()) return;
    const { id } = message;
    const owner = host();
    if (message.kind === "hello" && owner) {
      const now = Date.now();
      for (const [key, value] of offers)
        if (value.expires <= now) offers.delete(key);
      if (offers.size >= 32 || offers.has(id)) return;
      const nonce = crypto.randomUUID();
      offers.set(id, { nonce, expires: now + 5000 });
      await send({ kind: "challenge", id, nonce });
    } else if (message.kind === "command" && owner) {
      const offer = offers.get(id);
      if (offer?.nonce !== message.nonce || Date.now() >= offer.expires) return;
      offers.delete(id);
      const active = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
      const ok = await owner.command(message.action, active).then(
        () => !active.aborted,
        () => false,
      );
      await send({ kind: "reply", id, nonce: message.nonce, ok });
    } else if (message.kind === "challenge") {
      const request = requests.get(id);
      if (!request || request.nonce) return;
      request.nonce = message.nonce;
      await send({
        kind: "command",
        id,
        nonce: message.nonce,
        action: request.action,
      });
    } else if (message.kind === "reply") {
      const request = requests.get(id);
      if (request?.nonce === message.nonce) request.finish(message.ok);
    }
  }
  bus.onmessage = (event) => {
    void receive(event.data).catch(() => {
      /* Untrusted or expired packet. */
    });
  };
  signal.addEventListener(
    "abort",
    () => {
      bus.close();
      for (const request of requests.values()) request.finish(false);
      offers.clear();
      notify();
      listeners.clear();
    },
    { once: true },
  );

  async function command(input: WebTaskCommand, caller: AbortSignal) {
    const active = AbortSignal.any([
      signal,
      caller,
      AbortSignal.timeout(20000),
    ]);
    const parsed = action.safeParse(input);
    check(parsed.success);
    const value = parsed.data;
    check(current() && !active.aborted && requests.size < 16);
    const id = crypto.randomUUID();
    const ok = await new Promise<boolean>((resolve) => {
      const cancel = () => finish(false);
      function finish(ok: boolean) {
        requests.delete(id);
        active.removeEventListener("abort", cancel);
        resolve(ok);
      }
      requests.set(id, { action: value, finish });
      active.addEventListener("abort", cancel, { once: true });
      void send({ kind: "hello", id }).catch(cancel);
    });
    check(current() && !active.aborted && ok);
  }
  return { watch, changed, command };
}
