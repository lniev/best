import { afterEach, expect, it, vi } from "vitest";
import { tabDropAt } from "../../../../../src/renderer/src/workbench/browser-tab-drag";

afterEach(() => vi.unstubAllGlobals());

function hitTest() {
  const strip = { contains: () => true } as unknown as HTMLElement;
  const elementFromPoint = vi.fn();
  vi.stubGlobal("document", { elementFromPoint });
  const drop = (clientX: number, clientY: number) =>
    tabDropAt({ clientX, clientY }, strip, "web");
  return { drop, elementFromPoint };
}

it("reorders over a sibling tab and ignores the current tab, toolbar buttons and empty bar space", () => {
  const { drop, elementFromPoint } = hitTest();
  const overBar = (id?: string) => ({
    closest: (selector: string) => selector === "[data-tool-tab-bar]"
      ? {} : id ? { dataset: { toolTabId: id } } : null,
  });
  elementFromPoint.mockReturnValue(overBar("other"));
  expect(drop(115, 24)).toEqual({ kind: "tab", id: "other" });
  elementFromPoint.mockReturnValue(overBar("web"));
  expect(drop(225, 24)).toBeUndefined();
  elementFromPoint.mockReturnValue(overBar());
  expect(drop(470, 25)).toBeUndefined();
});

it("detaches in either pane, including the previous split target, or beyond the window", () => {
  const { drop, elementFromPoint } = hitTest();
  elementFromPoint.mockReturnValue({
    closest: (selector: string) => selector === "[data-split-target]" ? { dataset: { splitTarget: "web" } } : null,
  });
  expect(drop(418, 440)).toEqual({ kind: "window" });
  expect(elementFromPoint).toHaveBeenCalledWith(418, 440);
  expect(drop(120, 71)).toEqual({ kind: "window" });
  elementFromPoint.mockReturnValue(null);
  expect(drop(-100, 24)).toEqual({ kind: "window" });
  expect(drop(2300, 90)).toEqual({ kind: "window" });
});
