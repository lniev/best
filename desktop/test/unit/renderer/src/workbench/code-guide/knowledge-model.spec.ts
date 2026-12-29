import { describe, expect, it } from "vitest";
import type { GuideTopic } from "@best/contracts";
import { knowledgeMap, topicDue, topicKey, topicStatus, type KnowledgeProject } from "../../../../../../src/renderer/src/workbench/code-guide/knowledge-model";

let n = 0;
const make = (patch: Partial<GuideTopic> = {}): GuideTopic => ({
  projectId: "00000000-0000-4000-8000-000000000001",
  conversationId: "00000000-0000-4000-8000-000000000002",
  taskId: "00000000-0000-4000-8000-000000000003",
  guideId: "00000000-0000-4000-8000-000000000004",
  step: 0, concept: "概念", title: "标题", status: "new", reps: 0, occurrences: 1,
  path: "src/a.ts", line: 1, automatic: false, updatedAt: 1 + n++, ...patch,
});
const local = (d: number, h: number, m = 0) => new Date(2025, 0, d, h, m).getTime();

describe("knowledge-model", () => {
  it("压缩目录树并统计，topicKey 按 step 区分", () => {
    const topics = [make({ path: "README.md", step: 0 }), make({ path: "src/app/core/x.ts", status: "known", step: 1 }), make({ path: "src/app/core/y.ts", status: "review", step: 2 })];
    expect(new Set(topics.map(topicKey)).size).toBe(3);
    const map = knowledgeMap(topics, "", "all", 100);
    expect(map.branches.find((b) => b.path === "src/app/core")).toMatchObject({ name: "src/app/core", count: 2, known: 1, due: 1 });
    expect(map.branches.map((b) => b.name)).toContain("根目录");
  });
  it("全局统计互斥、最早待复习优先，到期时间区分", () => {
    const manual = make({ status: "review" });
    const overdue = make({ status: "learning", due: local(1, 8) });
    const todayLater = make({ status: "known", due: local(1, 20) });
    const tomorrowZero = make({ status: "known", due: local(2, 0) });
    const now = local(1, 12);
    const map = knowledgeMap([manual, overdue, todayLater, tomorrowZero], "", "all", now);
    expect(map).toMatchObject({ due: 2, known: 2, study: 0, overdue: 1, next: overdue });
    expect(knowledgeMap([manual], "", "due", now).visible).toBe(0);
    expect(knowledgeMap([todayLater], "", "due", now).visible).toBe(1);
    expect(knowledgeMap([tomorrowZero], "", "all", local(2, 0)).next).toBe(tomorrowZero);
    expect(topicStatus(tomorrowZero, local(2, 0))).toBe("review");
    expect(knowledgeMap([manual, overdue, todayLater, tomorrowZero], "", "due", now).visible).toBe(2);
    expect(topicDue(overdue, now)).toBe("已到期");
    expect(topicDue(todayLater, now)).toBe("今天 20:00");
    expect(topicDue(tomorrowZero, now)).toBe("明天 00:00");
    expect(topicDue(make(), now)).toBe("");
  });
  it("筛选忽略大小写，limit 仅限制显示", () => {
    const topics = [make({ path: "src/AUTH/x.ts", title: "Token" }), make({ concept: "Auth", due: 0, status: "review" }), make({ title: "登录", status: "learning" })];
    const before = [...topics];
    const map = knowledgeMap(topics, "auth", "all", 100, 1);
    expect(map.visible).toBe(2);
    expect(map.next?.due).toBe(0);
    expect(map.branches[0].due).toBe(1);
    expect(map.branches.reduce((s, b) => s + b.count, 0)).toBe(1);
    expect(topics).toEqual(before);
    expect(knowledgeMap(topics, "token", "all", 100).visible).toBe(1);
    expect(knowledgeMap(topics, "", "all", 100).visible).toBe(3);
  });
  it("多项目按 projectId 归属而非相对目录，同目录互不合并并测试根路径与子目录主题", () => {
    const p1 = "00000000-0000-4000-8000-000000000011";
    const p2 = "00000000-0000-4000-8000-000000000012";
    const projects: KnowledgeProject[] = [
      { id: p1, name: "Alpha", authorized: true },
      { id: p2, name: "Beta", authorized: true },
    ];
    const sharedA = make({ projectId: p1, path: "src/app/x.ts", title: "A 共享目录" });
    const sharedB = make({ projectId: p2, path: "src/app/y.ts", title: "sharedB" });
    const rootA = make({ projectId: p1, path: "README.md", title: "A 根路径" });
    const subB = make({ projectId: p2, path: "src/app/core/z.ts", title: "subB" });
    const map = knowledgeMap([sharedA, sharedB, rootA, subB], "", "all", 100, undefined, projects);
    expect(map.branches).toHaveLength(2);
    const branchA = map.branches.find((b) => b.projectId === p1);
    const branchB = map.branches.find((b) => b.projectId === p2);
    expect(branchA).toMatchObject({ name: "Alpha", count: 2 });
    expect(branchB).toMatchObject({ name: "Beta", count: 2 });
    expect(branchA!.topics).toEqual([]);
    const dirA = branchA!.children.find((c) => c.path === "src/app");
    const dirB = branchB!.children.find((c) => c.path === "src/app");
    expect(dirA).toMatchObject({ name: "src/app", count: 1 });
    expect(dirA!.topics.map((t) => t.title)).toEqual(["A 共享目录"]);
    expect(dirB).toBeDefined();
    expect(dirB).toMatchObject({ name: "src/app", count: 2 });
    expect(dirB!.topics.map((t) => t.title)).toEqual(["sharedB"]);
    expect(dirB!.children).toHaveLength(1);
    expect(dirB!.children[0].topics.map((t) => t.title)).toContain("subB");
    expect(branchA!.children.map((c) => c.name)).toContain("根目录");
    expect(branchA!.children.find((c) => c.name === "根目录")!.topics.map((t) => t.title)).toEqual(["A 根路径"]);
    expect(map.visible).toBe(4);
  });
  it("同名 alias 不同 projectId 显示名区分，撤权项目不计入统计、次序与 next，name/alias 搜索均匹配", () => {
    const p1 = "00000000-0000-4000-8000-000000000021";
    const p2 = "00000000-0000-4000-8000-000000000022";
    const p3 = "00000000-0000-4000-8000-000000000023";
    const now = local(1, 12);
    const projects: KnowledgeProject[] = [
      { id: p1, name: "Project One", alias: "同名", authorized: true },
      { id: p2, name: "Project Two", alias: "同名", authorized: true },
      { id: p3, name: "Project Three", alias: "Revoked", authorized: false },
    ];
    const t1 = make({ projectId: p1, path: "src/a.ts", status: "known", due: local(1, 8), title: "一号" });
    const t2 = make({ projectId: p2, path: "src/b.ts", status: "learning", due: local(1, 14), title: "二号" });
    const t3 = make({ projectId: p3, path: "src/c.ts", status: "learning", due: local(1, 1), title: "三号" });
    const map = knowledgeMap([t1, t2, t3], "", "all", now, undefined, projects);
    expect(map.branches.map((b) => b.projectId)).toEqual([p1, p2]);
    expect(map.visible).toBe(2);
    expect(map.branches).toHaveLength(2);
    const names = map.branches.map((b) => b.name!);
    expect(new Set(names).size).toBe(2);
    expect(names[0]).not.toBe(names[1]);
    expect(names.some((name) => name.includes("同名"))).toBe(true);
    expect(map.next?.projectId).not.toBe(p3);
    expect(map.next).toBe(t1);
    expect(map.due).toBe(1);
    expect(map.overdue).toBe(1);
    expect(map.known).toBe(0);
    expect(map.study).toBe(1);
    expect(map.branches.map((b) => b.projectId)).not.toContain(p3);
    const searchName = knowledgeMap([t1, t2, t3], "project two", "all", now, undefined, projects);
    expect(searchName.branches.map((b) => b.projectId)).toEqual([p2]);
    expect(searchName.visible).toBe(1);
    const searchAlias = knowledgeMap([t1, t2, t3], "同名", "all", now, undefined, projects);
    expect([...searchAlias.branches.map((b) => b.projectId)].sort()).toEqual([p1, p2].sort());
    expect(searchAlias.visible).toBe(2);
    const searchRevoked = knowledgeMap([t1, t2, t3], "project three", "all", now, undefined, projects);
    expect(searchRevoked.visible).toBe(0);
    expect(searchRevoked.branches).toEqual([]);
  });
});
