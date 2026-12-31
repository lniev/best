import { useState, type DragEvent } from "react";
import type { LocalProject } from "@best/desktop-sdk";
import { reorderProjects, type SidebarProject } from "./sidebar-projects";

type Drag =
  | { type: "project"; key: string; id: string }
  | { type: "thread"; key: string; id: string; owner: string | null };
type Marker = { key: string; edge: "before" | "after" | "inside" };
const format = "application/x-everon-sidebar";

export function useSidebarDrag(
  projects: SidebarProject[],
  movable: ReadonlySet<string>,
  disabled: boolean,
  onReorder: (ids: string[]) => void,
  onMove: (conversationId: string, projectId: string | null) => void,
) {
  const [drag, setDrag] = useState<Drag>();
  const [marker, mark] = useState<Marker>();
  function reset() {
    setDrag(undefined);
    mark(undefined);
  }
  function source(item: Drag) {
    if (disabled || (item.type === "thread" && !movable.has(item.id))) return;
    return {
      draggable: true,
      onDragStart(event: DragEvent) {
        // Neither paths nor conversation data go on the system drag board.
        event.dataTransfer.setData(format, item.type);
        event.dataTransfer.effectAllowed = "move";
        setDrag(item);
      },
      onDragEnd: reset,
    };
  }

  function target(key: string, folder: LocalProject | null, root = false) {
    if (disabled || !drag) return;
    const id = folder && !folder.projectless ? folder.id : null;
    if (drag.type === "thread") {
      if (!movable.has(drag.id) || drag.owner === id || (id && !folder?.authorized)) return;
    } else if (!id || !root || drag.id === id) return;
    const action = (event: DragEvent) => {
      if (!event.dataTransfer.types.includes(format)) return;
      if (drag.type === "thread")
        return { edge: "inside" as const, run: () => onMove(drag.id, id) };
      const rect = event.currentTarget.getBoundingClientRect();
      const y = (event.clientY - rect.top) / rect.height;
      // The center of a row takes its place in either direction.
      const before = y < 1 / 3 || (y <= 2 / 3 &&
        projects.findIndex((p) => p.root.id === drag.id) > projects.findIndex((p) => p.root.id === id));
      const edge = before ? "before" : "after";
      const order = id && reorderProjects(projects, drag.id, id, edge);
      if (order) return { edge, run: () => onReorder(order) } as const;
    };
    return {
      "data-project-drop": marker?.key === key ? marker.edge : undefined,
      onDragOver(event: DragEvent) {
        const next = action(event);
        if (!next) {
          mark(undefined);
          return;
        }
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        if (marker?.key !== key || marker.edge !== next.edge)
          mark({ key, edge: next.edge });
      },
      onDragLeave(event: DragEvent) {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        if (marker?.key === key) mark(undefined);
      },
      onDrop(event: DragEvent) {
        const next = action(event);
        reset();
        if (next) {
          event.preventDefault();
          next.run();
        }
      },
    };
  }
  return { source, target, pinned: drag?.key };
}
