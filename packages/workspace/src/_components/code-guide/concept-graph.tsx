import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@best/ui/button";
import type { GuideTopic } from "@best/contracts";
import { Controls, Handle, MarkerType, Position, ReactFlow, useReactFlow, useStore, type Edge, type Node, type NodeProps } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { conceptKey, conceptNames, conceptRelations, type ConceptRelation } from "./concept-model";
import flow from "./architecture-canvas.module.css";
import css from "./concept-graph.module.css";

type ConceptRelationKind = ConceptRelation["kind"];
const LABELS: Record<ConceptRelationKind, string> = { parent: "上位", prerequisite: "前置", child: "子概念", next: "后续", related: "相关" };
type NodeData = { name: string; alias?: string; category?: string; badge?: string; state: "ok" | "missing" | "ambiguous"; center: boolean; disabled: boolean; onSelect?: () => void };
type CNode = Node<NodeData, "concept">;
function ConceptNode({ data }: NodeProps<CNode>) {
  const inner = <><b>{data.center ? "当前" : data.badge}</b><span className={css.name} title={data.name}>{data.name}</span>
    {(data.alias || data.category || data.state !== "ok") && <small>{data.state === "missing" ? "未收录" : data.state === "ambiguous" ? "同名待确认" : data.center && data.alias ? `别名 ${data.alias}` : data.category ? `分类 ${data.category}` : data.alias ? `别名 ${data.alias}` : ""}</small>}</>;
  return (
    <div className={css.node}>
      {data.center ? <span className={`${css.card} ${css.center}`}>{inner}</span>
        : <Button variant="ghost" type="button" className={`${css.card} nodrag nopan`} aria-label={`切换概念 ${data.name}`} disabled={data.disabled} onClick={() => data.onSelect?.()}>{inner}</Button>}
      <Handle type="target" position={Position.Top} isConnectable={false} className={css.handle} />
      <Handle type="source" position={Position.Bottom} isConnectable={false} className={css.handle} />
    </div>
  );
}
const NODE_TYPES = { concept: ConceptNode };
const UP: ConceptRelationKind[] = ["parent", "prerequisite"];
const DOWN: ConceptRelationKind[] = ["child", "next", "related"];
const UP_LIMIT = 3;
const DOWN_LIMIT = 3;
const ARIA = { "controls.ariaLabel": "概念图控制", "controls.zoomIn.ariaLabel": "放大", "controls.zoomOut.ariaLabel": "缩小", "controls.fitView.ariaLabel": "铺满" };
const FIT_VIEW_OPTIONS = { padding: { left: "12px", right: "12px", top: "14px", bottom: "56px" } } as const;

// React Flow's initial fit does not follow a resizable split pane. Subscribe
// only to its measured width so user zoom and panning survive data refreshes.
function FitOnResize() {
  const width = useStore(state => state.width);
  const { fitView } = useReactFlow<CNode, Edge>();
  useEffect(() => {
    if (width <= 0) return;
    const frame = requestAnimationFrame(() => void fitView(FIT_VIEW_OPTIONS));
    return () => cancelAnimationFrame(frame);
  }, [width, fitView]);
  return null;
}

export default function ConceptGraph({ topic, topics, active, onSelect }: { topic: GuideTopic; topics: GuideTopic[]; active: boolean; onSelect(topic: GuideTopic): void }) {
  const key = conceptKey(topic);
  const flowId = useId();
  const [showAll, setShowAll] = useState(false);
  const all = useMemo(() => conceptRelations(topics, topic), [topics, topic]);
  const upAll = all.filter((r) => UP.includes(r.kind));
  const downAll = all.filter((r) => DOWN.includes(r.kind));
  const upFit = upAll.slice(0, UP_LIMIT);
  const relatedPick = downAll.find((r) => r.kind === "related");
  const downFit = [
    ...downAll.filter((r) => r.kind !== "related").slice(0, relatedPick ? DOWN_LIMIT - 1 : DOWN_LIMIT),
    ...(relatedPick ? [relatedPick] : []),
  ];
  const nodes: CNode[] = [];
  const edges: Edge[] = [];
  const edge = (source: string, target: string, r: ConceptRelation, id: string): Edge => ({
    id, source, target, type: "smoothstep", selectable: false,
    markerEnd: r.kind === "related" ? undefined : { type: MarkerType.ArrowClosed, width: 14, height: 14, color: "var(--ev-text-muted)" },
    style: { stroke: "var(--ev-text-muted)", strokeDasharray: r.kind === "related" ? "5 4" : undefined },
  });
  const append = (r: ConceptRelation, x: number, y: number, above: boolean) => {
    const other = r.topic;
    const id = "n" + nodes.length;
    const canonical = other ? conceptNames(other) : [];
    nodes.push({
      id, type: "concept", position: { x, y }, draggable: false, selectable: false,
      data: {
        name: canonical[0] ?? r.name,
        alias: other && canonical[1] ? canonical[1] : undefined,
        category: other && canonical[0] ? other.definition?.category : undefined,
        badge: LABELS[r.kind],
        state: r.ambiguous ? "ambiguous" : other ? "ok" : "missing",
        center: false,
        disabled: !active || !other || !!r.ambiguous,
        onSelect: other ? () => onSelect(other) : undefined,
      },
    });
    edges.push(edge(above ? id : "center", above ? "center" : id, r, "e" + id));
  };
  const names = conceptNames(topic);
  nodes.push({
    id: "center", type: "concept", position: { x: 128, y: 100 }, draggable: false, selectable: false,
    data: {
      name: names[0] ?? topic.concept,
      alias: names[1],
      category: topic.definition?.category,
      state: "ok",
      center: true,
      disabled: false,
    },
  });
  const place = (rs: ConceptRelation[], y: number, above: boolean) => {
    const n = rs.length;
    rs.forEach((r, i) => append(r, 128 + (i - (n - 1) / 2) * 128, y, above));
  };
  place(upFit, 0, true);
  place(downFit, 200, false);
  const more = all.filter((r) => ![...upFit, ...downFit].includes(r));
  return (
    <section className={css.root} aria-label="概念关系图">
      <div className={css.canvas}>
        <ReactFlow<CNode, Edge> id={flowId} className={flow.canvas} key={key} nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} fitView fitViewOptions={FIT_VIEW_OPTIONS} minZoom={0.3} maxZoom={1.2} nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} proOptions={{ hideAttribution: true }} zoomOnScroll={false} preventScrolling={false} zoomOnPinch={active} panOnDrag ariaLabelConfig={ARIA}>
          <FitOnResize />
          <Controls showInteractive={false} orientation="horizontal" fitViewOptions={FIT_VIEW_OPTIONS} />
        </ReactFlow>
      </div>
      <p className={css.legend}>{all.length > 0 ? "箭头表示层级或学习顺序，虚线表示相关" : "尚未记录概念关系"}</p>
      {more.length > 0 && (
        <div className={css.more}>
          <Button variant="ghost" type="button" className={css.toggle} aria-expanded={showAll} onClick={() => setShowAll((v) => !v)}>{showAll ? "收起更多关系" : `展开更多关系（${more.length}）`}</Button>
          {showAll && <ul className={css.list}>{more.map((r, i) => {
            const linked = r.topic !== undefined && !r.ambiguous;
            return <li key={linked && r.topic ? r.kind + conceptKey(r.topic) : `${r.kind}-${i}`}>{linked
              ? <Button variant="ghost" type="button" className={css.item} disabled={!active} onClick={() => onSelect(r.topic!)}><b>{LABELS[r.kind]}</b><span>{conceptNames(r.topic!)[0]}</span></Button>
              : <span className={css.item}><b>{LABELS[r.kind]}</b><span>{r.name}</span><small>{r.ambiguous ? "同名待确认" : "未收录"}</small></span>}</li>;
          })}</ul>}
        </div>
      )}
    </section>
  );
}
