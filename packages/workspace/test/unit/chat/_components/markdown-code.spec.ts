import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { code as shiki } from "@streamdown/code";
import type { HighlightOptions, HighlightResult } from "streamdown";
import { Reply } from "../../../../src/chat/_components/markdown";
import { CodeAttachmentContext } from "../../../../src/chat/_components/markdown-code";

test("streamed fences keep their text nodes and controls, deferring highlighting until closed", async (t) => {
  // Minimal React DOM host. Exercise the real Streamdown fence context and
  // delegated button events without a clipboard, browser or network access.
  const doc = Object.assign(new EventTarget(), {
    nodeType: 9,
    activeElement: null,
  });
  const win = {
    document: doc,
    HTMLIFrameElement: class {},
    location: new URL("https://workspace.test"),
  };
  class Host extends EventTarget {
    tagName: string;
    nodeType: number;
    nodeValue: string;
    ownerDocument = doc;
    style = { setProperty() {} };
    attrs = new Set<string>();
    parentNode?: Host;
    childNodes: Host[] = [];
    constructor(name: string, value = "") {
      super();
      this.tagName = name.toUpperCase();
      this.nodeType = name ? 1 : 3;
      this.nodeValue = value;
    }
    setAttribute(name: string) {
      this.attrs.add(name);
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    appendChild(node: Host) {
      node.parentNode = this;
      this.childNodes.push(node);
    }
    insertBefore(node: Host, reference: Host) {
      node.parentNode = this;
      this.childNodes.splice(this.childNodes.indexOf(reference), 0, node);
    }
    removeChild(node: Host) {
      this.childNodes.splice(this.childNodes.indexOf(node), 1);
    }
    get firstChild(): Host | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): Host | null {
      return this.childNodes.at(-1) ?? null;
    }
    get textContent(): string {
      return this.nodeType === 3
        ? this.nodeValue
        : this.childNodes.map((n) => n.textContent).join("");
    }
    set textContent(text: string) {
      this.childNodes = [];
      if (text) this.appendChild(new Host("", text));
    }
    closest(): Host | undefined {
      return this.attrs.has("data-best-code-block")
        ? this
        : this.parentNode?.closest();
    }
    find(key: string): Host | undefined {
      if (this.tagName === key || this.attrs.has(key)) return this;
      for (const child of this.childNodes) {
        const match = child.find(key);
        if (match) return match;
      }
    }
    querySelector() {
      return this.find("CODE");
    }
  }
  Object.assign(doc, {
    defaultView: win,
    createElement: (tag: string) => new Host(tag),
    createElementNS: (_ns: string, tag: string) => new Host(tag),
    createTextNode: (text: string) => new Host("", text),
  });
  // Base UI checks native button refs against their document's realm.
  Object.assign(win, { HTMLElement: Host });
  Object.assign(globalThis, {
    window: win,
    document: doc,
    HTMLElement: Host,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  t.after(() => {
    for (const name of ["window", "document", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"])
      Reflect.deleteProperty(globalThis, name);
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const calls: Array<{
    code: string;
    apply?: (value: HighlightResult) => void;
  }> = [];
  t.mock.method(
    shiki,
    "highlight",
    (options: HighlightOptions, apply?: (value: HighlightResult) => void) => {
      calls.push({ code: options.code, apply });
      return null;
    },
  );
  const pending = Promise.withResolvers<void>();
  const writes: string[] = [];
  t.mock.getter(globalThis, "navigator", () => ({
    clipboard: {
      writeText: async (text: string) => {
        if (writes.push(text) === 1) await pending.promise;
      },
    },
  }));
  const host = new Host("div");
  const root = createRoot(host as unknown as Element);
  const attached: string[] = [];
  const render = (
    content: string,
    status: "generating" | "completed" = "generating",
  ) =>
    act(async () =>
      root.render(
        createElement(
          CodeAttachmentContext.Provider,
          {
            value(element, text, language) {
              assert.equal(element.textContent, text);
              assert.equal(language, "js");
              attached.push(text);
              return "已加入";
            },
          },
          createElement(Reply, { content, status }),
        ),
      ),
    );
  const click = (button: Host) =>
    act(async () => {
      const event = new Event("click", { bubbles: true });
      Object.defineProperty(event, "target", { value: button });
      host.dispatchEvent(event);
    });
  const source =
    "x".repeat(2047) +
    "🚲" +
    "\t\n\n    next()  ".repeat(200) +
    "\nconsole.log(1)";
  const fence = "~~~js\n";
  try {
    await render(fence + source);
    const pre = host.find("PRE")!;
    const text = host.find("CODE")!;
    const prefix = text.firstChild;
    const copy = host.find("data-best-code-copy")!;
    const attach = host.find("data-best-code-attach")!;
    assert.equal(text.textContent, source);
    assert.ok(prefix && prefix.nodeValue.length < source.length);
    assert.ok(text.childNodes.every((node) => node.nodeValue.isWellFormed()));
    await click(copy);
    assert.equal(copy.textContent, "复制中");
    await click(attach);
    assert.match(host.textContent, /已加入/);
    for (let frame = 1; frame <= 60; frame++) {
      await render(fence + source + ";".repeat(frame));
      await act(async () => t.mock.timers.tick(16));
    }
    const latest = source + ";".repeat(60);
    assert.equal(text.textContent, latest);
    assert.equal(host.find("PRE"), pre);
    assert.equal(host.find("CODE"), text);
    assert.equal(text.firstChild, prefix);
    assert.equal(host.find("data-best-code-copy"), copy);
    assert.equal(host.find("data-best-code-attach"), attach);
    assert.equal(copy.textContent, "复制代码");
    assert.doesNotMatch(host.textContent, /已加入/);
    await click(attach);
    await click(copy);
    await act(async () => pending.reject(new Error("stale")));
    assert.equal(copy.textContent, "已复制");
    assert.deepEqual(writes, [source, latest]);
    assert.deepEqual(attached, writes);
    await act(async () => t.mock.timers.tick(500));
    assert.equal(calls.length, 0);
    await render(fence + latest + "\n~~~");
    await act(async () => t.mock.timers.tick(500));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].code, latest);
    await render(fence + source + ";new\n~~~");
    await act(async () =>
      calls[0].apply?.({ tokens: [[{ content: "stale" }]] }),
    );
    assert.equal(host.find("CODE")?.textContent, source + ";new");
    await render(fence + source + ";new\n~~~", "completed");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].code, source + ";new");
    await act(async () =>
      calls[1].apply?.({ tokens: [[{ content: calls[1].code }]] }),
    );
    assert.equal(host.find("CODE")?.firstChild?.tagName, "SPAN");
    assert.equal(host.find("CODE")?.textContent, calls[1].code);

    // A nested fence is not marked incomplete by Streamdown. Rapid updates
    // must still supersede the previous highlight request before it starts.
    for (const suffix of ["1", "12", "123"]) {
      await render("> ```js\n> const value = " + suffix);
      await act(async () => t.mock.timers.tick(20));
    }
    assert.equal(calls.length, 2);
    await render("> ```js\n> const value = 123\n> ```");
    await act(async () => t.mock.timers.tick(500));
    assert.equal(calls.length, 3);
    assert.equal(calls[2].code, "const value = 123");
  } finally {
    await act(async () => root.unmount());
  }
});
