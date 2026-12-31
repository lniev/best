import { Button } from "@best/ui/button";
import flow from "./architecture-canvas.module.css";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CodeGuide } from "@best/contracts";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type FitViewOptions,
  type Node,
  type NodeProps,
  type NodeTypes,
  type EdgeTypes,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import ELK, { type ElkNode } from "elkjs/lib/elk.bundled.js";
import { ChevronDown, ChevronRight, Table2 } from "lucide-react";
import css from "./database-diagram.module.css";

type Entity = NonNullable<CodeGuide["analysis"]>["entities"][number];
type Field = Entity["fields"][number];
type Link = { from: number; ff: number; to: number; tf: number; label: string };
type TableData = {
  index: number;
  label: string;
  missing: string;
  fields: Field[];
  disabled: boolean;
  selected: boolean;
  compact: boolean;
  onSelect(index: number): void;
};
type TableNode = Node<TableData, "table">;
type EdgeData = { title: string; selected: boolean; path?: string };
type Layout = { points: { x: number; y: number }[]; routes: Array<string | undefined> };

const W = 188;
const HEAD = 32;
const ROW = 22;
const MAX_ROWS = 24;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 2;
const FIT: FitViewOptions<TableNode> = { padding: 0.16, maxZoom: 1.1 };
const ARIA = {
  "controls.ariaLabel": "画布控制",
  "controls.zoomIn.ariaLabel": "放大",
  "controls.zoomOut.ariaLabel": "缩小",
  "controls.fitView.ariaLabel": "适应",
};
const BORDER = 2;
const MISSING_H = 22;
const nodeHeight = (rows: number, missing = 0) => HEAD + rows * ROW + BORDER + (missing ? MISSING_H : 0);
const handleTop = (row: number) => HEAD + row * ROW + ROW / 2;

/** 展示行：主键/外键字段 + 被其他外键引用的字段；不足两行时补 1~2 个普通字段；上限 24 行。 */
function chooseRows(entities: Entity[]): { rows: Field[][]; links: Link[]; missing: string[][] } {
  const seen = new Map<string, number>();
  entities.forEach((e, i) => seen.set(e.name, seen.has(e.name) ? -1 : i));
  const referenced = entities.map(() => new Set<string>());
  for (const e of entities) {
    for (const f of e.fields) {
      if (!f.ref) continue;
      const t = seen.get(f.ref.table);
      if (t === undefined || t < 0) continue;
      const target = entities[t]!;
      if (!target.fields.some((x) => x.name === f.ref!.field)) continue;
      referenced[t]!.add(f.ref.field);
    }
  }
  const rows = entities.map((e, i) => {
    const keys = e.fields.filter((f) => f.primary || f.ref || referenced[i]!.has(f.name));
    return (keys.length ? keys : e.fields.slice(0, 2)).slice(0, MAX_ROWS);
  });
  const links: Link[] = [];
  const missing: string[][] = entities.map(() => []);
  entities.forEach((e, from) => {
    rows[from]!.forEach((f, ff) => {
      if (!f.ref) return;
      const to = seen.get(f.ref.table) ?? -1;
      const end = `${f.ref.table}.${f.ref.field}`;
      if (to < 0) {
        missing[from]!.push(`${f.name} → ${end}（表未定位）`);
        return;
      }
      const matches = entities[to]!.fields.filter((x) => x.name === f.ref!.field);
      const tf = matches.length === 1 ? rows[to]!.findIndex((x) => x.name === f.ref!.field) : -1;
      if (matches.length === 1 && tf >= 0) links.push({ from, ff, to, tf, label: `${e.name}.${f.name} → ${end}` });
      else missing[from]!.push(`${f.name} → ${end}（${to < 0 ? "表未定位" : "字段未定位"}）`);
    });
  });
  return { rows, links, missing };
}

function TableView({ data }: NodeProps<TableNode>) {
  return (
    <div className={css.table}>
      <Button
        type="button" variant="ghost"
        className={`${css.head} nodrag nopan`}
        data-selected={data.selected}
        disabled={data.disabled}
        aria-pressed={data.selected}
        aria-label={`数据表 ${data.label}`}
        title={data.label}
        onClick={() => {
          if (!data.disabled) data.onSelect(data.index);
        }}
      >
        <strong className={css.name}>{data.label}</strong>
      </Button>
      <ul className={css.rows}>
        {data.fields.map((f, r) => (
          <li key={`${r}:${f.name}`} className={css.row} title={`${f.name} (${f.type})`}>
            <Handle
              id={`in-${r}`}
              type="target"
              position={data.compact ? Position.Right : Position.Left}
              style={{ top: handleTop(r), opacity: 0 }}
              isConnectable={false}
            />
            <span className={f.primary ? css.pk : f.ref ? css.fk : css.blank} aria-hidden="true">
              {f.primary && f.ref ? "PK/FK" : f.primary ? "PK" : f.ref ? "FK" : ""}
            </span>
            <span className={css.field}>{f.name}</span>
            <span className={css.type}>{f.type}</span>
            <Handle
              id={`out-${r}`}
              type="source"
              position={Position.Right}
              style={{ top: handleTop(r), opacity: 0 }}
              isConnectable={false}
            />
          </li>
        ))}
      </ul>
      {data.missing ? (
        <p className={css.missing} title={data.missing}>
          {data.missing}
        </p>
      ) : null}
    </div>
  );
}

function EdgeView(props: EdgeProps) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, markerEnd, data, pathOptions } =
    props;
  const [path] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: pathOptions?.borderRadius,
    offset: pathOptions?.offset,
  });
  const info = data as EdgeData | undefined;
  const title = info?.title ?? "";
  const d = info?.path ?? path;
  return (
    <g className={css.edge} data-selected={info?.selected ? "true" : "false"} aria-label={title}>
      <title>{title}</title>
      <path id={id} d={d} fill="none" markerEnd={markerEnd} className="react-flow__edge-path" />
    </g>
  );
}
const NODE_TYPES: NodeTypes = { table: TableView };
const EDGE_TYPES: EdgeTypes = { flow: EdgeView };

async function computeLayout(
  rows: Field[][],
  links: Link[],
  missing: string[][],
  compact: boolean,
): Promise<Layout> {
  const elk = new ELK();
  const g = await elk.layout<ElkNode>({
    id: "db",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.direction": compact ? "DOWN" : "RIGHT",
      "elk.spacing.nodeNode": "40",
      "elk.layered.spacing.nodeNodeBetweenLayers": compact ? "24" : "54",
      "elk.spacing.edgeNode": "16",
    },
    children: rows.map((list, i) => ({
      id: `n${i}`,
      width: W,
      height: nodeHeight(list.length, missing[i]!.length),
      layoutOptions: { "elk.portConstraints": "FIXED_POS" },
      ports: list.flatMap((_, r) => [
        {
          id: `n${i}-out-${r}`,
          width: 0,
          height: 0,
          x: W,
          y: handleTop(r) + 1,
          layoutOptions: { "elk.port.side": "EAST" },
        },
        {
          id: `n${i}-in-${r}`,
          width: 0,
          height: 0,
          x: compact ? W : 0,
          y: handleTop(r) + 1,
          layoutOptions: { "elk.port.side": compact ? "EAST" : "WEST" },
        },
      ]),
    })),
    edges: links.map((l, i) => ({
      id: `e${i}`,
      sources: [`n${l.from}-out-${l.ff}`],
      targets: [`n${l.to}-in-${l.tf}`],
    })),
  });
  const byId = new Map((g.children ?? []).map((c) => [c.id, c]));
  const points = rows.map((_, i) => ({ x: byId.get(`n${i}`)?.x ?? 0, y: byId.get(`n${i}`)?.y ?? 0 }));
  const routes = links.map((_, i) => {
    const section = g.edges?.find((e) => e.id === `e${i}`)?.sections?.[0];
    if (!section?.startPoint || !section?.endPoint) return undefined;
    const pts = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
    return pts.map((p, k) => `${k === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
  });
  return { points, routes };
}

export default function DatabaseDiagram({
  entities,
  selected,
  active,
  onSelect,
}: {
  entities: NonNullable<CodeGuide["analysis"]>["entities"];
  selected: number;
  active: boolean;
  onSelect(index: number): void;
}) {
  const instanceId = useId();
  const [open, setOpen] = useState(true);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [compact, setCompact] = useState(false);
  const wrap = useRef<HTMLDivElement | null>(null);
  const inst = useRef<ReactFlowInstance<TableNode, Edge> | null>(null);
  const lastSize = useRef("");

  const { rows, links, missing } = useMemo(() => chooseRows(entities), [entities]);

  useEffect(() => {
    let cancelled = false;
    computeLayout(rows, links, missing, compact)
      .then((next) => {
        if (!cancelled) setLayout(next);
      })
      .catch(() => {
        if (cancelled) return;
        let maxH = 0;
        const points = rows.map((list, i) => {
          const h = nodeHeight(list.length, missing[i]!.length);
          const p = { x: Math.floor(i / 2) * (W + 48), y: i % 2 === 0 ? 0 : maxH + 48 };
          if (i % 2 === 0) maxH = h;
          return p;
        });
        setLayout({ points, routes: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [rows, links, missing, compact]);

  useEffect(() => {
    const el = wrap.current;
    if (!open || !el) return;
    const fit = () => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      setCompact(r.width > 0 && r.width < 500);
      if (!inst.current) return;
      const key = `${Math.round(r.width)}x${Math.round(r.height)}`;
      if (key === lastSize.current) return;
      lastSize.current = key;
      inst.current?.fitView(FIT);
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [open]);

  useEffect(() => {
    if (!open || !layout) return;
    const raf = requestAnimationFrame(() => inst.current?.fitView(FIT));
    return () => cancelAnimationFrame(raf);
  }, [layout, open]);

  if (entities.length === 0) return null;

  const nodes: TableNode[] = layout
    ? entities.map((e, i) => ({
        id: `n${i}`,
        type: "table",
        position: layout.points[i] ?? { x: 0, y: 0 },
        width: W,
        height: nodeHeight(rows[i]!.length, missing[i]!.length),
        draggable: false,
        selectable: false,
        connectable: false,
        data: {
          index: i,
          label: entities.some((x, j) => j !== i && x.name === e.name) ? `#${i + 1} · ${e.name}` : e.name,
          missing: missing[i]!.length ? `未定位：${missing[i]!.join("；")}` : "",
          fields: rows[i]!,
          disabled: !active,
          selected: selected === i,
          compact,
          onSelect,
        },
      }))
    : [];

  const edges: Edge[] = layout
    ? links.map((l, i) => {
        const activeEdge = l.from === selected || l.to === selected;
        const self = l.from === l.to;
        const data: EdgeData = { title: l.label, selected: activeEdge, path: layout.routes[i] };
        return {
          id: `e${i}-${l.from}-${l.ff}-${l.to}-${l.tf}`,
          source: `n${l.from}`,
          target: `n${l.to}`,
          sourceHandle: `out-${l.ff}`,
          targetHandle: `in-${l.tf}`,
          type: "flow",
          selectable: false,
          zIndex: activeEdge ? 2 : 0,
          data,
          pathOptions: self ? { borderRadius: 16, offset: 24 + (i % 4) * 8 } : undefined,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
            color: activeEdge ? "var(--ev-link)" : "var(--ev-text-primary)",
          },
        };
      })
    : [];

  return (
    <section className={css.root} aria-label="表关系图">
      <header className={css.bar}>
        <span className={css.title}>
          <Table2 size={14} aria-hidden="true" />
          <span>表关系图</span>
          <span className={css.count}>{entities.length}</span>
        </span>
        <span className={css.legend}>外键 → 引用列</span>
        <Button
          type="button" variant="ghost"
          className={css.toggle}
          aria-expanded={open}
          aria-label={open ? "收起表关系图" : "展开表关系图"}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "收起" : "展开"}
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        </Button>
      </header>
      {open && (
        <div className={css.canvas} ref={wrap} data-active={active ? "true" : "false"}>
          {!layout && <p className={css.loading} role="status">正在绘制表关系图…</p>}
          {layout && (
            <ReactFlow<TableNode, Edge>
              id={`database-${instanceId}`}
              className={flow.canvas}
              nodes={nodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              fitView
              fitViewOptions={FIT}
              minZoom={MIN_ZOOM}
              maxZoom={MAX_ZOOM}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable={false}
              nodesFocusable={false}
              edgesFocusable={false}
              zoomOnScroll={false}
              preventScrolling={false}
              panOnScroll={false}
              zoomOnDoubleClick={false}
              deleteKeyCode={null}
              ariaLabelConfig={ARIA}
              attributionPosition="bottom-left"
              onNodeClick={(event, node) => {
                if (node.data.disabled) return;
                const target = event.target as HTMLElement | null;
                if (target && target.closest("button")) return;
                node.data.onSelect(node.data.index);
              }}
              onInit={(instance) => {
                inst.current = instance;
                instance.fitView(FIT);
                lastSize.current = "";
              }}
            >
              <Background gap={18} />
              <Controls showInteractive={false} position="bottom-right" />
            </ReactFlow>
          )}
        </div>
      )}
    </section>
  );
}
