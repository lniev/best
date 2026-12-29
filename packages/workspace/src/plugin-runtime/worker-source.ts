// A classic script asset, kept as literal source so bundlers cannot capture
// helper functions or rewrite it for a Node environment. The whole Worker
// is untrusted. The renderer validates even messages from the private port.
export const workerSource = String.raw`((rows, sdk) => {
  // No DOM realm or peer connections, including in engines that might
  // expose additional communication APIs to workers in the future.
  if (self.origin !== "null" || "RTCPeerConnection" in self ||
      "webkitRTCPeerConnection" in self || "window" in self) throw Error();
  const { port1, port2 } = new MessageChannel();
  const reply = port1.postMessage.bind(port1);
  const encode = JSON.stringify;
  const nodes = new Map();
  const listeners = new Map();
  const inputs = new Map();
  let writes = [];
  let size = 0;
  let accepting = true;
  let stopped = false;
  let deliver;
  const schedule = sdk && self.setTimeout.bind(self);

  function reject() {
    if (!stopped) reply("");
    stopped = true;
    throw Error();
  }
  function write(op, id, text) {
    size += text.length;
    if (!accepting || stopped || writes.length >= 128 ||
        text.length > 131072 || size > 262144) reject();
    writes.push([op, id, text]);
  }

  for (const [id, initial, text, event] of rows) {
    let value = initial;
    let content = text;
    const handlers = [];
    const node = Object.freeze({
      id,
      get value() { return value; },
      set value(next) {
        if (event !== "input") reject();
        value = String(next);
        write("value", id, value);
      },
      get textContent() { return content; },
      set textContent(next) {
        content = String(next);
        write("text", id, content);
      },
      addEventListener(type, fn) {
        if (!event || type !== event || typeof fn !== "function" || handlers.length >= 32) reject();
        handlers.push(fn);
      }
    });
    nodes.set(id, node);
    listeners.set(id, handlers);
    if (event === "input") inputs.set(id, next => { value = next; });
  }
  Object.defineProperty(self, "document", {
    value: Object.freeze({
      getElementById: id => nodes.get(id) ?? null,
      querySelector: selector => selector.startsWith("#") ? nodes.get(selector.slice(1)) ?? null : null
    })
  });

  // One synchronous batch per delivered event. Initial writes are flushed
  // only after the script has returned to the event loop.
  port1.onmessage = ({ data: [seq, type, id, value] }) => {
    if (stopped) return;
    accepting = true;
    try {
      if (sdk && type === "sdk") deliver(value);
      if (type === "input") inputs.get(id)(value);
      if (type === "input" || type === "click") {
        const target = nodes.get(id);
        for (const fn of listeners.get(id)) fn.call(target, { type, target, currentTarget: target });
      }
      // SDK promises (including local validation errors) settle in
      // microtasks. Keep just this bounded batch open for one turn.
      if (sdk && type !== "ping") schedule(() => {
        if (!stopped) flush(seq);
      }, 0);
      else flush(seq);
    } catch {
      reject();
    }
  };
  function flush(seq) {
    accepting = false;
    reply(encode([seq, writes]));
    writes = [];
    size = 0;
  }
  if (sdk) {
    const channel = new MessageChannel();
    const submit = channel.port1.postMessage.bind(channel.port1);
    Object.defineProperty(self, "__bestViewV1", { value: Object.freeze({
      listen(fn) {
        if (deliver || typeof fn !== "function") reject();
        deliver = fn;
      },
      send(text) {
        if (!deliver || stopped || typeof text !== "string" || text.length > 32768) reject();
        submit(text);
      }
    }) });
    self.postMessage("port", [port2, channel.port2]);
  } else self.postMessage("port", [port2]);

  // Surface reduction only. Isolation comes from the opaque Worker, its
  // inherited policy and the receiving renderer's restricted protocol.
  for (const key of [
    "postMessage", "Worker", "SharedWorker", "BroadcastChannel", "importScripts",
    "fetch", "XMLHttpRequest", "WebSocket", "WebSocketStream", "WebTransport",
    "EventSource", "RTCPeerConnection", "indexedDB", "caches"
  ]) Object.defineProperty(self, key, { value: undefined, writable: false, configurable: false });
})`;
