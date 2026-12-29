import assert from "node:assert/strict";
import type { TestContext } from "node:test";

export function environment(t: TestContext) {
  // The component has no DOM output. Supply an event root for React and
  // drive the actual visibility, timer and auth listeners synchronously.
  let tick!: () => void;
  let cleared = false;
  const win = Object.assign(new EventTarget(), {
    location: new URL("https://workspace.test"),
    HTMLIFrameElement: class {},
    setInterval(callback: () => void, ms: number) {
      assert.equal(ms, 5000);
      tick = callback;
      return 1;
    },
    clearInterval() {
      cleared = true;
    },
  });
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    defaultView: win,
    activeElement: null,
  });
  const element = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: doc,
    replaceChildren() {},
    dataset: {},
  }) as unknown as HTMLElement;
  function provide(target: object, key: string, value: unknown) {
    const prior = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(target, key, prior);
      else Reflect.deleteProperty(target, key);
    });
  }
  provide(globalThis, "window", win);
  provide(globalThis, "document", doc);
  provide(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  provide(navigator, "onLine", true);
  return {
    win,
    doc,
    element,
    provide,
    tick: () => tick(),
    cleared: () => cleared,
  };
}
