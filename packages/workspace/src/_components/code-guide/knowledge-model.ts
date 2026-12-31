import type { GuideTopic, LocalProject } from "@best/contracts";
import { conceptMatches } from "./concept-model";

export type KnowledgeProject = Pick<LocalProject, "id" | "name" | "alias" | "authorized">;

export type TopicFilter = "all" | "due" | "review" | "known" | "learn";

export type TopicBranch = {
  name: string;
  path: string;
  children: TopicBranch[];
  topics: GuideTopic[];
  count: number;
  known: number;
  due: number;
  projectId?: string;
};

type Node = { name: string; path: string; dirs: Map<string, Node>; topics: GuideTopic[] };
export type ProjectEntry = { label: string; search: string };
const ROOT = "根目录";
const baseName = (p: KnowledgeProject) => p.alias?.trim() || p.name;
const emptyNode = (name = "", path = ""): Node => ({ name, path, dirs: new Map(), topics: [] });
const authorizedProjects = (projects: readonly KnowledgeProject[]): KnowledgeProject[] => {
  const seen = new Set<string>();
  return Array.isArray(projects) ? projects.filter((p) => p && p.authorized === true && !seen.has(p.id) && seen.add(p.id)) : [];
};
const projectEntries = (projects: readonly KnowledgeProject[]): Map<string, ProjectEntry> => {
  const counts = new Map<string, number>();
  for (const p of projects) counts.set(baseName(p), (counts.get(baseName(p)) ?? 0) + 1);
  const seen = new Map<string, number>();
  const result = new Map<string, ProjectEntry>();
  for (const p of projects) {
    const base = baseName(p);
    let label = base;
    if ((counts.get(base) ?? 0) > 1) {
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      label = `${base}（${n}）`;
    }
    result.set(p.id, { label, search: [p.name, p.alias ?? "", label].join(" ").toLowerCase() });
  }
  return result;
};
const projectLabel = (projects: Map<string, ProjectEntry>, id: string) => projects.get(id)?.label ?? "不可用项目";
const hasTime = (t: GuideTopic): t is GuideTopic & {due: number} => typeof t.due === "number" && Number.isFinite(t.due);
const dueTime = (t: GuideTopic) => (hasTime(t) ? t.due : Number.POSITIVE_INFINITY);

export function topicStatus(topic: GuideTopic, now: number): GuideTopic["status"] {
  if (topic.status === "review" || (hasTime(topic) && topic.due <= now)) return "review";
  return topic.status;
}
const isKnown = (t: GuideTopic, now: number) => t.status === "known" && topicStatus(t, now) === "known";
const isDue = (t: GuideTopic, now: number) => topicStatus(t, now) === "review";
const isOverdue = (t: GuideTopic, now: number) => isDue(t, now) && hasTime(t) && t.due <= now;

function orderTopics(topics: GuideTopic[], now: number): GuideTopic[] {
  const rank = (t: GuideTopic) => (isDue(t, now) ? (hasTime(t) ? 0 : 1) : 2);
  const tie = (a: GuideTopic, b: GuideTopic) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path) || a.line - b.line;
  return [...topics].sort((a, b) => {
    const r = rank(a) - rank(b);
    if (r) return r;
    return (rank(a) === 0 ? dueTime(a) - dueTime(b) || 0 : 0) || tie(a, b);
  });
}
const orderBranches = (branches: TopicBranch[]) =>
  [...branches].sort((a, b) => Number(b.due > 0) - Number(a.due > 0) || a.name.localeCompare(b.name));

function build(node: Node, now: number): TopicBranch {
  const topics = node.topics;
  const children = orderBranches([...node.dirs.values()].map((child) => build(child, now)));
  const ownKnown = topics.filter((t) => isKnown(t, now)).length;
  const ownDue = topics.filter((t) => isDue(t, now)).length;
  const known = ownKnown + children.reduce((s, c) => s + c.known, 0);
  const due = ownDue + children.reduce((s, c) => s + c.due, 0);
  const count = topics.length + children.reduce((s, c) => s + c.count, 0);
  if (topics.length === 0 && children.length === 1) {
    const only = children[0];
    return { name: `${node.name}/${only.name}`, path: only.path, children: only.children, topics: only.topics, count, known, due };
  }
  return { name: node.name, path: node.path, children, topics, count, known, due };
}

const dirsOf = (path: string) =>
  path.replace(/\\/g, "/").split("/").slice(0, -1).filter((p) => p && p !== "." && p !== "..");

function directoryBranches(topics: GuideTopic[], now: number): TopicBranch[] {
  const root = emptyNode();
  for (const topic of topics) {
    let parent = root;
    for (const dir of dirsOf(topic.path)) {
      let child = parent.dirs.get(dir);
      if (!child) {
        child = emptyNode(dir, parent.path ? `${parent.path}/${dir}` : dir);
        parent.dirs.set(dir, child);
      }
      parent = child;
    }
    parent.topics.push(topic);
  }
  const branches = [...root.dirs.values()].map((child) => build(child, now));
  if (root.topics.length > 0) branches.push(build({ ...emptyNode(ROOT), topics: root.topics }, now));
  return orderBranches(branches);
}

export function knowledgeMap(
  topics: GuideTopic[],
  query: string,
  filter: TopicFilter,
  now: number,
  limit?: number,
  projects?: readonly KnowledgeProject[],
): { branches: TopicBranch[]; projects?: Map<string, ProjectEntry>; shown: GuideTopic[]; available: GuideTopic[]; visible: number; known: number; study: number; due: number; overdue: number; next?: GuideTopic } {
  const needle = query.trim().toLowerCase();
  const all = Array.isArray(topics) ? topics : [];
  const allowed = projects === undefined ? undefined : authorizedProjects(projects);
  const allowedIds = allowed ? new Set(allowed.map((p) => p.id)) : undefined;
  // 授权集合只保留有授权项目来源的条目；部分来源失效时保留原计数，等待授权刷新。
  const visibleTopics = allowedIds ? all.filter((t) => allowedIds.has(t.projectId) && (!t.sources?.length || t.sources.every((s) => allowedIds.has(s.projectId)))) : all;
  let known = 0, due = 0, overdue = 0, study = 0, next: GuideTopic | undefined;
  for (const t of visibleTopics) {
    const status = topicStatus(t, now);
    if (status === "review") {
      due++;
      if (isOverdue(t, now)) overdue++;
      if (!next || dueTime(t) < dueTime(next) || (dueTime(t) === dueTime(next) && t.updatedAt > next.updatedAt)) next = t;
    } else if (status === "known") known++;
    else study++;
  }
  const tomorrow = new Date(now);
  if (Number.isFinite(tomorrow.getTime())) tomorrow.setHours(24, 0, 0, 0);
  const dayEnd = tomorrow.getTime();
  const projectMap = allowed ? projectEntries(allowed) : undefined;
  const projectText = (projectId: string) => projectMap?.get(projectId)?.search ?? "";
  const keep = (t: GuideTopic) => {
    const status = topicStatus(t, now);
    const pass =
      filter === "all" ||
      (filter === "due" && hasTime(t) && t.due < dayEnd) ||
      (filter === "review" && status === "review") ||
      (filter === "known" && status === "known") ||
      (filter === "learn" && status !== "review" && status !== "known");
    return pass && (!needle ||
      conceptMatches(t, needle) || t.title.toLowerCase().includes(needle) || t.path.toLowerCase().includes(needle) ||
      projectText(t.projectId).includes(needle) || (t.sources ?? []).some((s) =>
        projectText(s.projectId).includes(needle) || s.name.toLowerCase().includes(needle) ||
        s.title.toLowerCase().includes(needle) || s.path.toLowerCase().includes(needle)));
  };
  const matched = orderTopics(visibleTopics.filter(keep), now);
  const visible = matched.length;
  const shown = limit === undefined ? matched : matched.slice(0, Math.max(0, limit));

  if (allowed && projectMap) {
    const order = new Map(allowed.map((p, i) => [p.id, i]));
    const grouped = new Map<string, GuideTopic[]>();
    for (const topic of shown) {
      if (!projectMap.has(topic.projectId)) continue;
      const group = grouped.get(topic.projectId);
      if (group) group.push(topic);
      else grouped.set(topic.projectId, [topic]);
    }
    const branches: TopicBranch[] = [];
    for (const [id, group] of grouped) {
      const children = directoryBranches(group, now);
      branches.push({
        name: projectLabel(projectMap, id),
        path: id,
        children,
        topics: [],
        count: children.reduce((s, c) => s + c.count, 0),
        known: children.reduce((s, c) => s + c.known, 0),
        due: children.reduce((s, c) => s + c.due, 0),
        projectId: id,
      });
    }
    branches.sort((a, b) => Number(b.due > 0) - Number(a.due > 0) || (order.get(a.projectId!)! - order.get(b.projectId!)!) || a.name.localeCompare(b.name));
    return { branches, projects: projectMap, shown, available: visibleTopics, visible, known, study, due, overdue, next };
  }
  return { branches: directoryBranches(shown, now), shown, available: visibleTopics, visible, known, study, due, overdue, next };
}

export const topicKey = (t: GuideTopic): string =>
  [t.projectId, t.conversationId, t.taskId, t.guideId, t.step].join(":");

export function topicDue(topic: GuideTopic, now: number): string {
  if (!hasTime(topic)) return "";
  const due = new Date(topic.due), cur = new Date(now);
  if (topic.due <= now) return "已到期";
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((start(due) - start(cur)) / 86400000);
  const time = `${String(due.getHours()).padStart(2, "0")}:${String(due.getMinutes()).padStart(2, "0")}`;
  if (days === 0) return `今天 ${time}`;
  if (days === 1) return `明天 ${time}`;
  const md = `${String(due.getMonth() + 1).padStart(2, "0")}-${String(due.getDate()).padStart(2, "0")}`;
  const y = due.getFullYear() === cur.getFullYear() ? "" : `${due.getFullYear()}-`;
  return `${y}${md} ${time}`;
}
