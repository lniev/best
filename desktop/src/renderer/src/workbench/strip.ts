// Orca 1.4.214 · MIT · see desktop/third-party/orca-LICENSE.txt
// tab-bar/strip/{middle-button-default-guard,tab-strip-scroll-metrics,tab-strip-scroll-controls}.ts
import type { MouseEvent as ReactMouseEvent } from "react";

export function preventMiddleButtonDefault(event: ReactMouseEvent): void {
  if (event.button === 1) {
    // Cancel mouseup too: mousedown/auxclick alone cannot block Linux primary-selection paste into the next terminal.
    event.preventDefault();
  }
}

export type TabStripOverflowState = {
  hasOverflow: boolean;
  canScrollStart: boolean;
  canScrollEnd: boolean;
};

export const EMPTY_TAB_STRIP_OVERFLOW_STATE: TabStripOverflowState = {
  hasOverflow: false,
  canScrollStart: false,
  canScrollEnd: false,
};

/** A mouse wheel only scrolls vertically; turn it sideways on a horizontal strip. */
export function scrollStripSidewaysOnWheel(
  el: HTMLElement,
  event: WheelEvent,
): boolean {
  if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
    return false;
  }
  event.preventDefault();
  el.scrollLeft += event.deltaY;
  return true;
}

/** Vertical wheel scrolls the segments sideways, as the tab strip does; React's onWheel is passive. */
export function attachSidewaysWheel(
  el: HTMLDivElement | null,
): (() => void) | undefined {
  if (!el) {
    return undefined;
  }
  const onWheel = (event: WheelEvent): void => {
    scrollStripSidewaysOnWheel(el, event);
  };
  el.addEventListener("wheel", onWheel, { passive: false });
  return () => el.removeEventListener("wheel", onWheel);
}

type TabStripScrollBox = Pick<
  HTMLElement,
  "scrollWidth" | "clientWidth" | "scrollLeft"
>;

const OVERFLOW_EPSILON_PX = 1;

export function computeTabStripOverflowState(
  el: TabStripScrollBox,
): TabStripOverflowState {
  const maxScrollLeft = Math.max(0, el.scrollWidth - el.clientWidth);
  const hasOverflow = maxScrollLeft > OVERFLOW_EPSILON_PX;

  return {
    hasOverflow,
    canScrollStart: hasOverflow && el.scrollLeft > OVERFLOW_EPSILON_PX,
    canScrollEnd:
      hasOverflow && el.scrollLeft < maxScrollLeft - OVERFLOW_EPSILON_PX,
  };
}

export function sameTabStripOverflowState(
  left: TabStripOverflowState,
  right: TabStripOverflowState,
): boolean {
  return (
    left.hasOverflow === right.hasOverflow &&
    left.canScrollStart === right.canScrollStart &&
    left.canScrollEnd === right.canScrollEnd
  );
}

const TAB_STRIP_SCROLL_FRACTION = 0.75;
const TAB_STRIP_MIN_SCROLL_STEP_PX = 120;

export function scrollTabStripByStep(
  el: HTMLElement,
  direction: "start" | "end",
  behavior: ScrollBehavior = "smooth",
): void {
  el.scrollBy({
    left:
      direction === "start"
        ? -Math.max(
            TAB_STRIP_MIN_SCROLL_STEP_PX,
            el.clientWidth * TAB_STRIP_SCROLL_FRACTION,
          )
        : Math.max(
            TAB_STRIP_MIN_SCROLL_STEP_PX,
            el.clientWidth * TAB_STRIP_SCROLL_FRACTION,
          ),
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "instant"
      : behavior,
  });
}
