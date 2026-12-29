// Fixed source for the sandboxed document. Package data is read from an
// inert JSON block, never interpolated into this program or inserted as HTML.
export const rendererSource = String.raw`(() => {
  "use strict";
  const script = document.currentScript;
  const plan = JSON.parse(script.previousElementSibling.textContent);
  const recipient = self === top ? null : parent.parent;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  const refs = new Map();
  const images = new Map(plan.images);
  const pending = [];
  const lengths = new Map();
  let worker, port, url, timer, heartbeat;
  let seq = 0, active = 0, deadline = 0, ready = false;
  let pendingSize = 0, displayedSize = 0;
  let period = performance.now(), rate = 0;

  // The host channel and its challenge stay in this fixed document. Only
  // canonical request text comes from the untrusted Worker.
  let local, host, challenge, connecting, connected = false;
  let sdkPeriod = performance.now(), requests = 0;
  function connect() {
    if (!challenge || !connecting || connected) return;
    host.postMessage({requestId:connecting, method:"connect", params:{sdkMajor:1, challenge}});
    challenge = null;
  }
  function fromWorker({data, ports}) {
    if (signal.aborted) return;
    if (performance.now() - sdkPeriod >= 1000) { sdkPeriod = performance.now(); requests = 0; }
    if (++requests > 64 || ports.length || typeof data !== "string" || data.length > 32768) return blocked();
    try {
      const q = JSON.parse(data);
      if (!q || JSON.stringify(q) !== data || Object.keys(q).sort().join() !== "method,params,requestId" ||
          typeof q.requestId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(q.requestId)) return blocked();
      if (q.method === "connect") {
        if (connecting || Object.keys(q.params).join() !== "sdkMajor") return blocked();
        if (q.params.sdkMajor !== 1) return stop("unsupported");
        connecting = q.requestId;
        return connect();
      }
      if (!connected || !["context.get","host.call","views.open","files.selectRead","services.call","tasks.lookup",
          "tasks.get","tasks.subscribe","tasks.unsubscribe","tasks.cancel","tasks.readResult","disconnect"].includes(q.method)) return blocked();
      host.postMessage(q);
    } catch { blocked(); }
  }
  function fromHost({data, ports}) {
    if (signal.aborted) return;
    if (ports.length || !data || typeof data !== "object") return blocked();
    if (Object.hasOwn(data, "challenge")) {
      if (challenge !== undefined || Object.keys(data).length !== 1 ||
          typeof data.challenge !== "string" || !/^[0-9a-f]{32}$/.test(data.challenge)) return blocked();
      challenge = data.challenge;
      return connect();
    }
    if (!connected) {
      if (!connecting || challenge !== null || data.requestId !== connecting ||
          data.ok !== true || data.data !== null) return blocked();
      connected = true;
    }
    try {
      const text = JSON.stringify(data);
      if (text.length > 32768) return blocked();
      enqueue("sdk", "", text);
    } catch { blocked(); }
  }
  function bind(port) {
    if (signal.aborted || host) { port.close(); return blocked(); }
    host = port;
    host.onmessageerror = blocked;
    host.onmessage = fromHost;
    host.addEventListener("close", blocked, { signal });
    if (ready) host.postMessage(plan.prefix + "ready");
  }
  function desktopOffer(event) {
    if (event.isTrusted && event.source === self && event.origin === "null" &&
        event.data === plan.prefix + "offer" && event.ports.length === 1) bind(event.ports[0]);
  }
  function notify(status) {
    if (plan.sdk) {
      host?.postMessage(plan.prefix + status);
      return;
    }
    const message = plan.prefix + status;
    if (recipient) recipient.postMessage(message, "*");
    else document.title = message;
  }
  function releaseUrl() {
    if (url) URL.revokeObjectURL(url);
    url = undefined;
  }
  function stop(status) {
    if (signal.aborted) return;
    lifetime.abort();
    clearTimeout(timer);
    clearTimeout(heartbeat);
    port?.close();
    local?.close();
    worker?.terminate();
    releaseUrl();
    pending.length = 0;
    lengths.clear();
    refs.clear();
    images.clear();
    document.body.replaceChildren();
    if (status) notify(status);
    host?.close();
  }
  function blocked() { stop("blocked"); }
  function watch() {
    deadline = performance.now() + 2500;
    timer = setTimeout(() => stop("timeout"), 2500);
  }
  function send(type, id, value) {
    clearTimeout(heartbeat);
    active = ++seq;
    watch();
    port.postMessage([active, type, id, value]);
  }
  function advance() {
    if (signal.aborted || active || !ready) return;
    if (!pending.length) {
      heartbeat = setTimeout(() => send("ping", "", ""), 2000);
      return;
    }
    const [type, id, value] = pending.shift();
    pendingSize -= value.length;
    send(type, id, value);
  }
  function enqueue(type, id, value) {
    if (!ready || signal.aborted) return;
    if (performance.now() - period >= 1000) { period = performance.now(); rate = 0; }
    if (++rate > 128 || value.length > 131072) return blocked();
    const last = pending.at(-1);
    if (type === "input" && last?.[0] === type && last[1] === id) {
      pendingSize -= last[2].length;
      pending.pop();
    }
    pendingSize += value.length;
    if (pending.length >= 16 || pendingSize > 262144) return blocked();
    pending.push([type, id, value]);
    advance();
  }
  function account(id, length) {
    displayedSize += length - (lengths.get(id) ?? 0);
    lengths.set(id, length);
    return displayedSize <= 2097152;
  }
  function receive(event) {
    if (signal.aborted) return;
    if (performance.now() > deadline) return stop("timeout");
    const { data, ports } = event;
    if (!active || ports.length || typeof data !== "string" || data.length > 1600000) return blocked();
    try {
      const batch = JSON.parse(data);
      if (!Array.isArray(batch) || batch.length !== 2 || batch[0] !== active ||
          !Array.isArray(batch[1]) || batch[1].length > 128) return blocked();
      let size = 0;
      for (const update of batch[1]) {
        if (!Array.isArray(update) || update.length !== 3) return blocked();
        const [op, id, value] = update;
        const el = refs.get(id);
        if (!el || typeof value !== "string" || value.length > 131072) return blocked();
        size += value.length;
        if (size > 262144) return blocked();
        if (op === "value" && el.localName === "textarea") {
          if (pending.some(item => item[1] === id)) continue;
          if (value.length > el.maxLength) return blocked();
          if (!account(id, value.length)) return blocked();
          el.value = value;
        } else if (op === "text" && !el.childElementCount &&
                   !["textarea","img","br"].includes(el.localName)) {
          if (!account(id, value.length)) return blocked();
          el.textContent = value;
        } else return blocked();
      }
      clearTimeout(timer);
      active = 0;
      if (!ready) {
        ready = true;
        document.body.inert = false;
        notify("ready");
      }
      advance();
    } catch { blocked(); }
  }

  function make(node) {
    if (typeof node === "string") return document.createTextNode(node);
    // The shared parser owns the grammar. The renderer separately limits
    // the sinks: no URLs, names, form actions, HTML or event attributes.
    const { tag, attrs, children } = node;
    if (!allowed.has(tag)) throw Error();
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (tag === "img" && key === "src") {
        const image = images.get(value);
        if (!image || !image.startsWith("data:image/png;base64,")) throw Error();
        imageSize += image.length;
        if (imageSize > 4194304) throw Error();
        el.src = image;
      } else if (["class","id","aria-label","aria-live"].includes(key) ||
        (tag === "label" && key === "for") ||
        (tag === "img" && ["width","height","alt"].includes(key)) ||
        (tag === "textarea" && ["rows","maxlength","placeholder","spellcheck"].includes(key)) ||
        (tag === "button" && key === "type" && value === "button")) {
        el.setAttribute(key, value);
      } else throw Error();
    }
    if (el.id) {
      if (refs.has(el.id)) throw Error();
      refs.set(el.id, el);
    }
    if (tag === "button") el.type = "button";
    if (tag === "textarea") {
      el.autocomplete = "off";
      el.spellcheck = false;
      el.setAttribute("autocorrect", "off");
      if (el.maxLength < 0 || el.maxLength > 131072) el.maxLength = 131072;
    }
    for (const child of children) el.append(make(child));
    return el;
  }
  const allowed = new Set("main section header footer div h1 h2 h3 p label span strong small output textarea button br img".split(" "));
  let imageSize = 0;
  function start() {
    if (self.origin !== "null" || typeof Worker !== "function" ||
        typeof MessageChannel !== "function" || typeof URL.createObjectURL !== "function")
      return stop("unsupported");
    addEventListener("pagehide", () => stop(), { once: true, signal });
    addEventListener("securitypolicyviolation", blocked, { signal });
    for (const type of ["drop","dragover","dragstart","contextmenu"]) {
      addEventListener(type, event => event.preventDefault(), { capture: true, signal });
    }
    if (plan.sdk) {
      if (recipient) {
        const channel = new MessageChannel();
        recipient.postMessage(plan.prefix + "offer", "*", [channel.port2]);
        bind(channel.port1);
      } else addEventListener("message", desktopOffer, { signal });
    }
    document.body.inert = true;
    for (const text of plan.styles) {
      const style = document.createElement("style");
      style.nonce = script.nonce;
      style.textContent = text;
      document.head.append(style);
    }
    document.body.replaceChildren(...plan.nodes.map(make));
    const rows = [];
    for (const [id, el] of refs) {
      const isInput = el.localName === "textarea";
      const type = isInput ? "input" : el.localName === "button" ? "click" : "";
      const text = el.childElementCount || isInput ? "" : el.textContent;
      const value = isInput ? el.value : "";
      if (!account(id, text.length + value.length)) return blocked();
      rows.push([id, value, text, type]);
      if (type) el.addEventListener(type, () => {
        if (isInput && !account(id, el.value.length)) return blocked();
        enqueue(type, id, isInput ? el.value : "");
      }, { signal });
    }
    // Rows and classic scripts only enter the opaque Worker. No session
    // information, file map, host API, document handles or URLs are sent.
    const source = ['"use strict";', plan.workerSource + "(" + JSON.stringify(rows) + (plan.sdk ? ",true);" : ");"), ...plan.scripts].join("\n;\n");
    url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    worker = new Worker(url, { credentials: "omit" });
    watch();
    worker.onerror = event => { event.preventDefault(); stop("failed"); };
    worker.onmessageerror = blocked;
    worker.onmessage = event => {
      if (signal.aborted) return;
      if (port || event.ports.length !== (plan.sdk ? 2 : 1) || event.data !== "port") return blocked();
      clearTimeout(timer);
      releaseUrl();
      if (plan.sdk) {
        local = event.ports[1];
        local.onmessageerror = blocked;
        local.onmessage = fromWorker;
      }
      port = event.ports[0];
      port.onmessageerror = blocked;
      port.onmessage = receive;
      send("start", "", "");
    };
  }
  try { start(); } catch { blocked(); }
})();`;
