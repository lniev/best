export type TabDrop = { kind: "tab"; id: string } | { kind: "window" };

// Pointer capture keeps the pressed button as the event target. Hit test the
// release point, including empty bar space and drops outside the document.
export function tabDropAt(
  event: Pick<PointerEvent, "clientX" | "clientY">,
  strip: HTMLElement,
  id: string,
): TabDrop | undefined {
  const element = document.elementFromPoint(event.clientX, event.clientY);
  if (!element?.closest("[data-tool-tab-bar]")) return { kind: "window" };
  const tab = element?.closest<HTMLElement>("[data-tool-tab-id]");
  const other = tab?.dataset.toolTabId;
  if (tab && other && other !== id && strip.contains(tab)) return { kind: "tab", id: other };
}
