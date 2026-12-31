import { Button } from "@best/ui/button";
import flow from "./architecture-canvas.module.css";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CodeGuide, CodeGuidePosition } from "@best/contracts";
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getBezierPath,
  getViewportForBounds,
  type Edge,
  type EdgeProps,
  type FitViewOptions,
  type Node,
  type NodeProps,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import css from "./architecture.module.css";

const NODE_SIZE = { width: 154, height: 46 };
const SPACING = 26;
const MIN_ZOOM = 0.4;
const MAX_ZOOM = 2;
const PAN_LIMIT = 20000;
const FIT: FitViewOptions = { padding: 0.08, minZoom: 0.4, maxZoom: 1.2 };
const DEFAULT_VIEWPORT_OPTIONS = { padding: 0.1, maxZoom: 1.18 } as const;
const RESIZE_DEBOUNCE = 80;
const SIZE_TOLERANCE = 2;
const ARIA = {
  "controls.ariaLabel": "画布控制",
  "controls.zoomIn.ariaLabel": "放大",
  "controls.zoomOut.ariaLabel": "缩小",
  "controls.fitView.ariaLabel": "适应",
};

type Direction = "DOWN" | "RIGHT";
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type NodeData = { index: number; title: string; horizontal: boolean; selected: boolean; onSelect: (i: number) => void };
type ModuleNode = Node<NodeData, "module">;
type EdgeData = {
  index: number;
  label: string;
  verified: boolean;
  selected: boolean;
  onSelect: (i: number) => void;
  route?: { path: string; labelX: number; labelY: number };
};
type FlowEdge = Edge<EdgeData, "flow">;
type LayoutResult = { direction: Direction; points: Point[]; routes: EdgeData["route"][] };
const NO_EDGES: NonNullable<CodeGuide["architecture"]>["edges"] = [];

export type ArchitectureDiagramProps = {
  guide: CodeGuide;
  position: CodeGuidePosition;
  active: boolean;
  onPosition(next: CodeGuidePosition): void;
  onNode(step: number): void;
  onEdge(index: number): void;
  selectedEdge: number | null;
};

const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
const roundSize = (width: number, height: number): Size | null => {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width: Math.round(width), height: Math.round(height) };
};
const sameSize = (a: Size | null, b: Size | null) =>
  a !== null && b !== null && Math.abs(a.width - b.width) <= SIZE_TOLERANCE && Math.abs(a.height - b.height) <= SIZE_TOLERANCE;

function ModuleNodeView({ data }: NodeProps<ModuleNode>) {
  const handleStyle = { opacity: 0 };
  return (
    <div className={css.module}>
      <Handle type="target" position={data.horizontal ? Position.Left : Position.Top} isConnectable={false} style={handleStyle} />
      <Button
        type="button" variant="outline"
        className={`${css.nodeButton} nodrag nopan`}
        data-selected={data.selected ? "true" : "false"}
        aria-label={`模块 ${data.title}`}
        aria-pressed={data.selected}
        title={data.title}
        onClick={() => data.onSelect(data.index)}
      >
        <span className={css.nodeIndex} aria-hidden="true">{data.index + 1}</span>
        <span className={css.nodeTitle}>{data.title}</span>
      </Button>
      <Handle type="source" position={data.horizontal ? Position.Right : Position.Bottom} isConnectable={false} style={handleStyle} />
    </div>
  );
}

function FlowEdgeView(props: EdgeProps<FlowEdge>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, data } = props;
  const routed = data?.route;
  const [fallbackPath, fallbackX, fallbackY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const path = routed?.path ?? fallbackPath;
  const labelX = routed?.labelX ?? fallbackX;
  const labelY = routed?.labelY ?? fallbackY;
  const kind = data?.verified ? "verified" : "inferred";
  const selected = data?.selected ?? false;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        className={`${css.edgeLine} nodrag nopan`}
        data-kind={kind}
        data-selected={selected ? "true" : "false"}
        markerEnd={markerEnd}
        interactionWidth={24}
        style={{ strokeWidth: selected ? 2.2 : 1.6, strokeDasharray: data?.verified ? undefined : "5 4" }}
      />
      {data && (
        <path
          d={path}
          fill="none"
          stroke="transparent"
          strokeWidth={20}
          className="edge-hit nodrag nopan"
          style={{ cursor: "pointer", pointerEvents: "stroke" }}
          onClick={() => data.onSelect(data.index)}
        />
      )}
      {data && (
        <EdgeLabelRenderer>
          <Button
            type="button" variant="outline"
            className={`${css.edgeButton} nodrag nopan`}
            data-kind={kind}
            data-selected={selected ? "true" : "false"}
            aria-label={`边 ${data.label}`}
            aria-pressed={selected}
            title={data.label}
            style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
            onClick={() => data.onSelect(data.index)}
          >
            <span className={css.edgeBadge} aria-hidden="true">{data.index + 1}</span>
          </Button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const NODE_TYPES = { module: ModuleNodeView };
const EDGE_TYPES = { flow: FlowEdgeView };

async function computeLayout(
  count: number,
  edges: { from: string; to: string }[],
  direction: Direction,
): Promise<LayoutResult> {
  const elk = new ELK();
  const result: ElkNode = await elk.layout<ElkNode>({
    id: "architecture",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.spacing.nodeNode": String(SPACING),
      "elk.layered.spacing.nodeNodeBetweenLayers": String(SPACING),
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.edgeLabels.placement": "CENTER",
      "elk.spacing.edgeEdge": "24",
    },
    children: Array.from({ length: count }, (_, i) => ({ id: String(i + 1), ...NODE_SIZE })),
    edges: edges.map((edge, i) => ({
      id: `e${i}`,
      sources: [edge.from],
      targets: [edge.to],
      labels: [{ text: String(i + 1), width: 24, height: 20 }],
    })),
  });
  const byId = new Map((result.children ?? []).map((child) => [child.id, child]));
  const points = Array.from({ length: count }, (_, i) => {
    const child = byId.get(String(i + 1));
    return { x: child?.x ?? 0, y: child?.y ?? 0 };
  });
  const routes = edges.map((_, i) => {
    const sections = result.edges?.[i]?.sections;
    const section = sections?.[0];
    if (!section?.startPoint || !section?.endPoint) return undefined;
    const label = result.edges?.[i]?.labels?.[0];
    if (!label || label.x === undefined || label.y === undefined) return undefined;
    const { startPoint, bendPoints, endPoint } = section;
    const pts = [startPoint, ...(bendPoints ?? []), endPoint];
    const path = pts
      .map((p, k) => `${k === 0 ? "M" : "L"}${Math.round(p.x * 100) / 100} ${Math.round(p.y * 100) / 100}`)
      .join(" ");
    return { path, labelX: label.x + 12, labelY: label.y + 10 };
  });
  return { direction, points, routes };
}

export function ArchitectureDiagram({ guide, position, active, onPosition, onNode, onEdge, selectedEdge }: ArchitectureDiagramProps) {
  const instanceId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [direction, setDirection] = useState<Direction>("RIGHT");
  const [canvasSize, setCanvasSize] = useState<Size | null>(null);
  const [layout, setLayout] = useState<LayoutResult | null>(null);
  const [scrollable, setScrollable] = useState(false);
  const [failed, setFailed] = useState(false);
  const count = guide.steps.length;
  const rawEdges = guide.architecture?.edges ?? NO_EDGES;

  useEffect(() => {
    const root = rootRef.current;
    if (!active || !root) return;
    let timer: number | undefined;
    let pending: Size | null = null;
    let immediateFirst = true;
    const scroller = root.closest(`.${css.content}`);
    const observer = new ResizeObserver(() => {
      // In a short split view reserve wheel scrolling for reaching the
      // details below the diagram. Pinch and the zoom controls still work.
      setScrollable(!!scroller && scroller.scrollHeight > scroller.clientHeight);
      const rect = root.getBoundingClientRect();
      const next = roundSize(rect.width, rect.height);
      if (!next) return;
      const flush = () => {
        timer = undefined;
        const size = pending;
        pending = null;
        if (!size) return;
        setCanvasSize((prev) => (prev && prev.width === size.width && prev.height === size.height ? prev : size));
        setDirection(size.width < 600 ? "DOWN" : "RIGHT");
      };
      pending = next;
      if (immediateFirst) {
        // First measurement: apply right away so ReactFlow mounts with a real size.
        immediateFirst = false;
        window.clearTimeout(timer);
        flush();
        return;
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, RESIZE_DEBOUNCE);
    });
    observer.observe(root);
    if (scroller) observer.observe(scroller);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    const edges = rawEdges.map((e) => ({ from: String(e.from), to: String(e.to) }));
    computeLayout(count, edges, direction)
      .then((next) => {
        if (cancelled) return;
        setLayout(next);
        setFailed(false);
      })
      .catch(() => { if (!cancelled) { setLayout(null); setFailed(true); } });
    return () => { cancelled = true; };
  }, [active, direction, rawEdges, count]);

  const points = layout && layout.direction === direction ? layout.points : null;
  const routes = layout && layout.direction === direction ? layout.routes : null;

  const nodes: ModuleNode[] = points
    ? guide.steps.map((step, index) => ({
      id: String(index + 1),
      type: "module",
      position: points[index] ?? { x: index * (NODE_SIZE.width + SPACING), y: 0 },
      width: NODE_SIZE.width,
      height: NODE_SIZE.height,
      draggable: false,
      connectable: false,
      selectable: false,
      data: { index, title: step.title, horizontal: direction === "RIGHT", selected: position.step === index, onSelect: onNode },
    }))
    : [];

  const flowEdges: FlowEdge[] = points
    ? rawEdges.map((edge, index) => {
      const verified = edge.verified === true;
      const selected = selectedEdge === index;
      return {
        id: String(index),
        source: String(edge.from),
        target: String(edge.to),
        type: "flow" as const,
        selectable: false,
        zIndex: selected ? 2 : 0,
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: selected ? "var(--ev-link)" : verified ? "var(--ev-text-primary)" : "var(--ev-text-muted)" },
        data: { index, label: edge.label, verified, selected, onSelect: onEdge, route: routes?.[index] },
      };
    })
    : [];

  const { zoom, panX, panY } = position;
  const savedSize = useMemo<Size | null>(() => {
    const { viewportWidth, viewportHeight } = position;
    if (viewportWidth === undefined || viewportHeight === undefined) return null;
    return roundSize(viewportWidth, viewportHeight);
  }, [position]);
  const computedViewport = useMemo<Viewport>(() => {
    const fallbackZoom = MIN_ZOOM;
    if (!canvasSize || !points || count === 0) return { x: 0, y: 0, zoom: fallbackZoom };
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < count; i += 1) {
      const point = points[i];
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      minX = Math.min(minX, point.x);
      minY = Math.min(minY, point.y);
      maxX = Math.max(maxX, point.x + NODE_SIZE.width);
      maxY = Math.max(maxY, point.y + NODE_SIZE.height);
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) {
      return { x: 0, y: 0, zoom: fallbackZoom };
    }
    const bounds = { x: minX, y: minY, width: Math.max(maxX - minX, 1), height: Math.max(maxY - minY, 1) };
    const vp = getViewportForBounds(
      bounds,
      canvasSize.width,
      canvasSize.height,
      MIN_ZOOM,
      DEFAULT_VIEWPORT_OPTIONS.maxZoom,
      DEFAULT_VIEWPORT_OPTIONS.padding,
    );
    const clampedZoom = clamp(vp.zoom, MIN_ZOOM, DEFAULT_VIEWPORT_OPTIONS.maxZoom);
    const x = Number.isFinite(vp.x) ? clamp(vp.x, -PAN_LIMIT, PAN_LIMIT) : 0;
    const y = Number.isFinite(vp.y) ? clamp(vp.y, -PAN_LIMIT, PAN_LIMIT) : 0;
    if (!Number.isFinite(clampedZoom) || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { x: 0, y: 0, zoom: fallbackZoom };
    }
    return { x, y, zoom: clampedZoom };
  }, [canvasSize, points, count]);
  const defaultViewport = useMemo<Viewport>(() => {
    if (zoom === undefined || panX === undefined || panY === undefined) return computedViewport;
    if (!sameSize(savedSize, canvasSize)) return computedViewport;
    if (!Number.isFinite(zoom) || !Number.isFinite(panX) || !Number.isFinite(panY)) return computedViewport;
    const storedZoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    const storedX = clamp(panX, -PAN_LIMIT, PAN_LIMIT);
    const storedY = clamp(panY, -PAN_LIMIT, PAN_LIMIT);
    if (!Number.isFinite(storedZoom) || !Number.isFinite(storedX) || !Number.isFinite(storedY)) return computedViewport;
    return { zoom: storedZoom, x: storedX, y: storedY };
  }, [zoom, panX, panY, savedSize, canvasSize, computedViewport]);

  const handleMoveEnd = (_event: unknown, viewport: Viewport) => {
    if (!active) return;
    const rect = rootRef.current?.getBoundingClientRect();
    const size = rect ? roundSize(rect.width, rect.height) : null;
    const next = {
      zoom: clamp(viewport.zoom, MIN_ZOOM, MAX_ZOOM),
      panX: clamp(viewport.x, -PAN_LIMIT, PAN_LIMIT),
      panY: clamp(viewport.y, -PAN_LIMIT, PAN_LIMIT),
      ...(size ? { viewportWidth: size.width, viewportHeight: size.height } : {}),
    };
    const sameViewport =
      next.zoom === zoom &&
      next.panX === panX &&
      next.panY === panY &&
      (size === null || (position.viewportWidth === size.width && position.viewportHeight === size.height));
    if (sameViewport) return;
    onPosition({ ...position, ...next });
  };
  const flowKey = `${guide.id}:${direction}:${canvasSize ? `${canvasSize.width}x${canvasSize.height}` : "measure"}`;

  return (
    <div className={css.root} ref={rootRef} data-direction={direction}>
      {count === 0 && <div className={css.empty} role="status">暂无架构模块</div>}
      {active && count > 0 && !failed && !points && <div className={css.empty} role="status">正在绘制架构图…</div>}
      {failed && <div className={css.empty} role="status">架构图布局暂不可用</div>}
      {canvasSize && points && count > 0 && (
        <ReactFlow<ModuleNode, FlowEdge>
          id={`architecture-${instanceId}`}
          className={flow.canvas}
          key={flowKey}
          nodes={nodes}
          edges={flowEdges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          defaultViewport={defaultViewport}
          fitViewOptions={FIT}
          minZoom={MIN_ZOOM}
          maxZoom={MAX_ZOOM}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          nodesFocusable={false}
          edgesFocusable={false}
          panOnDrag
          zoomOnScroll={active && !scrollable}
          preventScrolling={!scrollable}
          zoomOnPinch={active}
          zoomOnDoubleClick={false}
          panOnScroll={false}
          deleteKeyCode={null}
          ariaLabelConfig={ARIA}
          onMoveEnd={handleMoveEnd}
        >
          <Background gap={18} />
          <Controls showInteractive={false} />
        </ReactFlow>
      )}
    </div>
  );
}
