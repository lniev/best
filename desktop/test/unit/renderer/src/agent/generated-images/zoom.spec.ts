import { expect, it } from "vitest";
import {
  limitPan,
  zoomAt,
} from "../../../../../../src/renderer/src/agent/generated-images/zoom";

const fit = { scale: 1, x: 0, y: 0 };

it("keeps the pointer over the same image point during zoom", () => {
  const view = zoomAt(fit, 2, 480, 300, 120, -40);
  expect(view).toEqual({ scale: 2, x: -120, y: 40 });
  expect(zoomAt(view, 1.5, 480, 300, 120, -40)).toEqual({
    scale: 3,
    x: -240,
    y: 80,
  });
  expect(zoomAt(view, 0.5, 480, 300, 120, -40)).toEqual(fit);
});

it("clamps large drags and rechecks the bounds when the window shrinks", () => {
  const moved = limitPan({ scale: 2, x: 500, y: -800 }, 480, 300);
  expect(moved).toEqual({ scale: 2, x: 240, y: -150 });
  expect(limitPan(moved, 300, 200)).toEqual({ scale: 2, x: 150, y: -100 });
});

it("bounds wheel input, resets the offset, and zooms about the centre for keyboard input", () => {
  const view = zoomAt(fit, 100, 480, 300);
  expect(view).toEqual({ scale: 8, x: 0, y: 0 });
  expect(zoomAt({ ...view, x: -100, y: 10 }, 0, 480, 300)).toEqual(fit);
  expect(zoomAt(fit, 0.8, 480, 300)).toEqual(fit);
});
