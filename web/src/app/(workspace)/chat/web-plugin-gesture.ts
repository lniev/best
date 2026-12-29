import type { AppAction } from "@best/workspace/plugin-app-host";

// Capture before React changes the panel. In particular the query button is
// already detached by the time the controls ask for the source snapshot.
export function controlGestures(
  slot: HTMLElement,
  signal: AbortSignal,
  current: () => boolean,
) {
  let click: MouseEvent | undefined;
  let outstanding: { action: AppAction; token: object } | undefined;
  function hit(button: HTMLButtonElement, event: MouseEvent) {
    if (event.detail === 1)
      return document.elementFromPoint(event.clientX, event.clientY) === button;
    const rect = button.getBoundingClientRect();
    return (
      document.elementFromPoint(
        rect.x + rect.width / 2,
        rect.y + rect.height / 2,
      ) === button
    );
  }
  function capture(event: MouseEvent) {
    click = undefined;
    const button = event.target;
    if (
      event instanceof MouseEvent &&
      event.isTrusted &&
      event.view === window &&
      event.button === 0 &&
      (event.detail === 0 || event.detail === 1) &&
      !event.defaultPrevented &&
      navigator.userActivation.isActive &&
      button instanceof HTMLButtonElement &&
      button.ownerDocument === document &&
      button === document.activeElement &&
      button.type === "button" &&
      button.matches(":enabled") &&
      slot.contains(button) &&
      button.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      }) &&
      hit(button, event) &&
      current()
    )
      click = event;
  }
  slot.addEventListener("click", capture, { capture: true, signal });
  function discard() {
    click = undefined;
    outstanding = undefined;
  }
  slot.addEventListener("click", discard, { signal });
  // Cancellation can remove the bubbling listener during this very click.
  signal.addEventListener("abort", discard, { once: true });

  function take(event = click) {
    const captured = click;
    click = undefined;
    if (
      !event ||
      captured !== event ||
      signal.aborted ||
      event.type !== "click" ||
      event.eventPhase !== Event.BUBBLING_PHASE ||
      !event.currentTarget ||
      event.currentTarget !== slot.firstElementChild ||
      event.defaultPrevented ||
      !navigator.userActivation.isActive ||
      !current()
    )
      throw new Error("请重新操作");
  }

  function send(
    action: AppAction,
    event: MouseEvent,
    run: (token: object) => Promise<void>,
  ) {
    take(event);
    // Unlike the source query, actions keep this exact button until send.
    if (
      event.target !== document.activeElement ||
      !slot.contains(document.activeElement)
    )
      throw new Error("请重新操作");
    const token = {};
    outstanding = { action, token };
    try {
      return run(token);
    } finally {
      outstanding = undefined;
    }
  }
  function consume(action: AppAction, token: object) {
    const value = outstanding;
    outstanding = undefined;
    return (
      value?.token === token &&
      value.action === action &&
      !signal.aborted &&
      current()
    );
  }
  return { take, send, consume };
}
