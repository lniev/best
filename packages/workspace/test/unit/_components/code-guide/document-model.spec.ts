import assert from "node:assert/strict";
import { test } from "node:test";
import { documentLearning, readGuideDocument } from "../../../../src/_components/code-guide/document-model.ts";

const id = "00000000-0000-4000-8000-000000000001";
const file = {
  path: "src/save.ts", startLine: 3, code: "return save();\n",
  notes: [{ line: 3, title: "返回", body: "调用方可以等待保存结果。" }],
};
const step = { title: "发起保存", summary: "提交内容", files: [file] };
const edge = { from: 1, to: 2, label: "保存", file: 1, note: 1, verified: true };
const architecture = {
  summary: "依次执行", edges: [edge], flows: [{ title: "保存", steps: [1, 2] }],
};
const guide = { id, title: "保存", steps: [step, { ...step, title: "等待保存" }], architecture };

test("导读文件只使用快照，不能把自报的证据和进度当作本机记录", () => {
  const parsed = readGuideDocument(JSON.stringify({ ...guide, progress: { known: [0] } }));
  assert.ok(parsed);
  assert.equal(parsed.architecture?.edges[0].verified, false);
  assert.equal(parsed.progress, undefined);
  assert.equal(parsed.steps[0].files[0].code, file.code);
});

test("无效文件、越界行号和断开的调用链回退为原文", () => {
  assert.equal(readGuideDocument("{"), undefined);
  for (const change of [
    { steps: [{ ...step, files: [{ ...file, path: "../other.ts" }] }] },
    { steps: [{ ...step, files: [{ ...file, notes: [{ ...file.notes[0], line: 4 }] }] }] },
    { architecture: { ...architecture, edges: [{ ...edge, file: 2 }] } },
    { architecture: { ...architecture, flows: [{ title: "反向", steps: [2, 1] }] } },
  ]) assert.equal(readGuideDocument(JSON.stringify({ ...guide, ...change })), undefined);
});

test("一次评分只影响当前导读的目标步骤，重复提交、其他文档和重置后互不影响", () => {
  const now = Date.UTC(2026, 0, 1);
  const model = documentLearning({ ...guide, progress: { revisit: [1] } }, now);
  const request = { ...model.binding, op: "rate", step: 1, grade: "good", expectedReview: 0 } as const;
  assert.equal(model.initial.due, 1);
  assert.equal(model.rate({ ...request, taskId: "other" }, now), undefined);
  const result = model.rate(request, now);
  assert.ok(result);
  assert.equal(result.due, 0);
  assert.equal(result.topics[0].status, "new");
  assert.equal(result.topics[1].status, "known");
  assert.ok(result.topics[1].due! > now);
  assert.equal(model.rate(request, now + 1), undefined);
  assert.equal(result.topics[1].reps, 1);
  assert.equal(documentLearning(guide, now).initial.topics[1].reps, 0);
});
