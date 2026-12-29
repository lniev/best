import { describe, expect, it } from "vitest";
import type { GuideConceptSource, GuideTopic } from "@best/contracts";
import { mergeConceptRequest, splitConceptRequest } from "../../../../../../src/renderer/src/workbench/code-guide/concept-edit";
import { conceptKey, conceptMatches, conceptNames, conceptRelations } from "../../../../../../src/renderer/src/workbench/code-guide/concept-model";
import { knowledgeMap } from "../../../../../../src/renderer/src/workbench/code-guide/knowledge-model";

const P1 = "00000000-0000-4000-8000-000000000031";
const P2 = "00000000-0000-4000-8000-000000000032";
const def = (patch: Partial<NonNullable<GuideTopic["definition"]>> = {}) => ({
  description: "描述", learningGoal: "目标", category: "类目", ...patch,
});
const make = (step: number, patch: Partial<GuideTopic> = {}): GuideTopic => ({
  projectId: P1, conversationId: "00000000-0000-4000-8000-000000000002", taskId: "00000000-0000-4000-8000-000000000003",
  guideId: "00000000-0000-4000-8000-000000000004", step, concept: "概念", title: "标题", status: "new", reps: 0, occurrences: 1,
  path: "src/a.ts", line: 1, automatic: false, updatedAt: 1, ...patch,
});
const source = (projectId: string, name: string) => ({
  projectId, taskId: "00000000-0000-4000-8000-000000000003", conversationId: "00000000-0000-4000-8000-000000000002",
  guideId: "00000000-0000-4000-8000-000000000004", step: 0, name, title: "标题", path: "src/a.ts", line: 1,
});

describe("concept-model", () => {
  it("汇总正式名、别名、来源名去重，并匹配别名与学习目标", () => {
    const t = make(0, { concept: "哈希", definition: def({ aliases: [" Digest ", "哈希"], learningGoal: "理解一致性" }), sources: [source(P1, "digest"), source(P1, "摘要")] });
    expect(conceptNames(t)).toEqual(["哈希", "Digest", "摘要"]);
    expect(conceptMatches(t, "digest")).toBe(true);
    expect(conceptMatches(t, "一致性")).toBe(true);
    expect(conceptMatches(t, "无关")).toBe(false);
    const hit = knowledgeMap([t], "digest", "all", 0).shown;
    const goal = knowledgeMap([t], "一致性", "all", 0).shown;
    expect(hit).toEqual([t]);
    expect(goal).toEqual([t]);
  });
  it("同名异义 key 不同，ambiguous 关系不跳转，唯一前置上位可跳转，未知名称仅未收录", () => {
    const a = make(0, { concept: "锁" }), b = make(1, { concept: "锁" });
    expect(conceptKey(a)).not.toBe(conceptKey(b));
    const pre = make(2, { concept: "事务", definition: def({ prerequisites: ["根"] }) });
    const parent = make(3, { concept: "并发", definition: def({ parents: ["根"] }) });
    const cur = make(4, { concept: "根", definition: def({ prerequisites: ["锁", "事务", "缺失"], parents: ["并发"] }) });
    const rels = conceptRelations([a, b, pre, parent, cur], cur);
    expect(rels.find((r) => r.name === "锁")).toMatchObject({ kind: "prerequisite", ambiguous: true });
    expect(rels.find((r) => r.name === "锁")?.topic).toBeUndefined();
    const missing = rels.find((r) => r.name === "缺失");
    expect(missing?.kind).toBe("prerequisite");
    expect(missing?.topic).toBeUndefined();
    expect(missing?.ambiguous).toBeUndefined();
    expect(rels.find((r) => r.name === "事务")?.topic).toBe(pre);
    expect(rels.find((r) => r.name === "并发")?.topic).toBe(parent);
  });
  it("反向查找 child/next 关系，自身引用不算邻居", () => {
    const child = make(1, { concept: "子", definition: def({ parents: ["根"] }) });
    const next = make(2, { concept: "后", definition: def({ prerequisites: ["根"] }) });
    const root = make(0, { concept: "根", definition: def({ parents: ["根"], prerequisites: ["根"] }) });
    const rels = conceptRelations([root, child, next], root);
    expect(rels.map((r) => [r.kind, r.name])).toEqual([["child", "子"], ["next", "后"]]);
  });
  it("反向重名无法判定时不乱连", () => {
    const a = make(0, { concept: "锁", conceptId: "a".repeat(64) });
    const b = make(1, { concept: "锁", conceptId: "b".repeat(64) });
    const p = make(2, { concept: "事务", definition: def({ prerequisites: ["锁"] }) });
    const rels = conceptRelations([a, b, p], a);
    expect(rels.filter((r) => r.kind === "next")).toHaveLength(0);
  });
  it("跨项目缺授权不搜出失权主题，旧版无 sources 主题保留", () => {
    const projects = [{ id: P1, name: "A", authorized: true }, { id: P2, name: "B", authorized: false }];
    const secret = make(0, { projectId: P2, concept: "密钥", sources: [source(P2, "密钥源")] });
    const legacy = make(1, { concept: "旧概念" });
    const map = knowledgeMap([secret, legacy], "密钥", "all", 0, undefined, projects);
    expect(map.visible).toBe(0);
    expect(knowledgeMap([secret, legacy], "", "all", 0, undefined, projects).shown).toEqual([legacy]);
  });
  it("跨项目 merge 同名异 id 只返回精确请求，同 id 不得合并", () => {
    const from = make(0, { projectId: P1, concept: "锁", conceptId: "a".repeat(64), sources: [source(P1, "锁"), source(P1, "锁二")] });
    const into = make(0, { projectId: P2, concept: "锁", conceptId: "b".repeat(64), sources: [source(P2, "锁")] });
    expect(mergeConceptRequest(from, into)).toStrictEqual({
      op: "merge", projectId: P1, from: from.conceptId, into: into.conceptId, fromCount: 2, intoCount: 1,
    });
    expect(mergeConceptRequest(from, { ...into, conceptId: from.conceptId })).toBeUndefined();
  });
  it("split 勾选 P2 来源返回精确请求并去除 name 空格，未知来源返回 undefined", () => {
    const p1 = source(P1, "P1源");
    const p2 = { ...source(P2, "P2源"), taskId: "00000000-0000-4000-8000-000000000013", conversationId: "00000000-0000-4000-8000-000000000012", guideId: "00000000-0000-4000-8000-000000000014", step: 3 };
    const topic = make(0, { projectId: P1, conceptId: "c".repeat(64), sources: [p1, p2] });
    expect(splitConceptRequest(topic, p2, "  拆分后  ")).toStrictEqual({
      op: "split", projectId: P2, conceptId: topic.conceptId, taskId: p2.taskId, conversationId: p2.conversationId,
      guideId: p2.guideId, step: 3, name: "拆分后", count: 2,
    });
    const missing: GuideConceptSource = { ...source(P2, "缺失"), guideId: "00000000-0000-4000-8000-000000000024" };
    expect(splitConceptRequest(topic, missing, "拆分后")).toBeUndefined();
  });
});
