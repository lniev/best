import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { controlGestures } from "@/app/(workspace)/chat/web-plugin-gesture";

// Model capture and React delegation separately. These tests exercise the
// verifier's rejection branches, not browser-generated trusted input.
function fixture(t: TestContext) {
  const root = {};
  const state = {
    current: true,
    visible: true,
    enabled: true,
    inside: true,
    hit: true,
  };
  const doc = {
    activeElement: {} as object,
    elementFromPoint: () => (state.hit ? doc.activeElement : null),
  };
  class Button {
    ownerDocument = doc;
    type = "button";
    getBoundingClientRect() {
      return { x: 0, y: 0, width: 40, height: 40 };
    }
    matches() {
      return state.enabled;
    }
    checkVisibility() {
      return state.visible;
    }
  }
  const button = new Button();
  doc.activeElement = button;
  const win = {};
  class Click {
    target = button;
    currentTarget: object | null = root;
    defaultPrevented = false;
    detail = 1;
    button = 0;
    isTrusted = true;
    type = "click";
    view = win;
    eventPhase = Event.BUBBLING_PHASE;
  }
  const activation = { isActive: true };
  for (const [key, value] of Object.entries({
    document: doc,
    window: win,
    navigator: { userActivation: activation },
    MouseEvent: Click,
    HTMLButtonElement: Button,
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const scope = new AbortController();
  const slot = {
    firstElementChild: root,
    contains: () => state.inside,
    addEventListener(
      _name: string,
      listener: (event: MouseEvent) => void,
      options: AddEventListenerOptions,
    ) {
      if (options.capture) capture = listener;
    },
  };
  let capture!: (event: MouseEvent) => void;
  const gestures = controlGestures(
    slot as unknown as HTMLElement,
    scope.signal,
    () => state.current,
  );
  const click = (changes: Partial<Click> = {}) => {
    const event = Object.assign(new Click(), changes) as unknown as MouseEvent;
    capture(event);
    return event;
  };
  return { gestures, scope, click, activation, doc, state, slot };
}

test("the original event and action token can each be used only once in the current dispatch", async (t) => {
  const { gestures, click } = fixture(t);
  const event = click();
  await gestures.send("allow", event, async (token) => {
    assert.notEqual(token, event);
    assert.equal(gestures.consume("allow", token), true);
    assert.equal(gestures.consume("allow", token), false);
  });
  assert.throws(() => gestures.take(event));
  await gestures.send("deny", click({ detail: 0 }), async (token) => {
    assert.equal(gestures.consume("allow", token), false);
    assert.equal(gestures.consume("deny", token), false);
  });
  await gestures.send("prepare", click(), async (token) => {
    await Promise.resolve();
    assert.equal(gestures.consume("prepare", token), false);
  });
});

test("reject untrusted, unrelated, detached, disabled, hidden, obscured and stale clicks", (t) => {
  const { click, gestures, state, activation, scope, doc, slot } = fixture(t);
  for (const change of [
    { isTrusted: false },
    { view: {} },
    { currentTarget: {} },
    { currentTarget: null },
    { button: 2 },
    { detail: 2 },
    { defaultPrevented: true },
    { type: "keydown" },
  ]) {
    assert.throws(() => gestures.take(click(change)));
  }
  for (const key of Object.keys(state) as (keyof typeof state)[]) {
    state[key] = false;
    assert.throws(() => gestures.take(click()));
    state[key] = true;
  }
  click();
  activation.isActive = false;
  assert.throws(() => gestures.take());
  activation.isActive = true;
  click();
  const previous = slot.firstElementChild;
  slot.firstElementChild = {};
  assert.throws(() => gestures.take());
  slot.firstElementChild = previous;
  const event = click();
  const original = doc.activeElement;
  doc.activeElement = {};
  assert.throws(() => gestures.send("input", event, async () => assert.fail()));
  assert.throws(() => gestures.take(click()));
  doc.activeElement = original;
  click();
  scope.abort();
  assert.throws(() => gestures.take());
});

test("query can replace the button before reading sources only within the original bubbling event", (t) => {
  const { gestures, click, doc } = fixture(t);
  const old = click();
  click();
  assert.throws(() => gestures.take(old));
  const later = click();
  Object.assign(later, { eventPhase: Event.NONE });
  assert.throws(() => gestures.take());
  click();
  doc.activeElement = {};
  gestures.take();
  assert.throws(() => gestures.take());
});
