import { test } from "node:test";
import assert from "node:assert/strict";
import {
  skillCommands,
  skillTail,
} from "../../../../../src/chat/_components/cloud-context/skill-options";
import { triggerAt } from "../../../../../src/chat/_components/cloud-context/triggers";

const row = (id: string, slug: string) => ({
  id,
  slug,
  revision: "v",
  name: "代码" + id,
  sources: ["本机"],
  description: "文档",
});

test("triggerAt detects mention and command triggers", () => {
  assert.deepEqual(triggerAt("@rev", 4), {
    type: "mention",
    query: "rev",
    start: 0,
    end: 4,
  });
  assert.deepEqual(triggerAt("/review", 7), {
    type: "command",
    query: "review",
    start: 0,
    end: 7,
  });
  const root = triggerAt("/", 1);
  assert.equal(root?.type, "command");
  assert.equal(root?.query, "");
  assert.equal(root?.start, 0);
  assert.equal(root?.end, 1);
  assert.equal(triggerAt("请 /review", 9), null);
});

test("triggerAt respects mid, selection and path exclusions", () => {
  assert.deepEqual(triggerAt("请 /review", 9, 9, true), {
    type: "command",
    query: "review",
    start: 2,
    end: 9,
  });
  assert.equal(triggerAt("/review", 7, 7, true)?.query, "review");
  assert.equal(triggerAt("/review", 3, 7), null);
  assert.equal(triggerAt("read /usr/bin", 13, 13, true), null);
  assert.equal(triggerAt("https://site", 12, 12, true), null);
});

test("skillCommands preserves distinct same-name skills, ranks exact hits and only runs on selection", () => {
  const rows = [
    row("review-code", "review-code"),
    row("a", "review"),
    row("b", "review"),
    { ...row("c", "review-disabled"), enabled: false },
  ];
  const ids: string[] = [];
  const source = {
    rows,
    pick: (r: { id: string }) => {
      ids.push(r.id);
      return true;
    },
  };
  const found = skillCommands(source, "review");
  assert.deepEqual(
    found.map((c) => c.name),
    ["review", "review", "review-code"],
  );
  assert.equal(new Set(found.map((c) => c.skillId)).size, 3);
  assert.equal(skillCommands(source, "").length, 3);
  assert.equal(skillCommands(source, "本机").length, 3);
  assert.equal(skillCommands(source, "文档").length, 3);
  assert.deepEqual(ids, []);
  found.forEach((c) => c.run());
  assert.deepEqual(
    ids,
    found.map((c) => c.skillId),
  );
});
test("skillTail keeps tail after prefix", () => {
  assert.equal(skillTail("/reVIEW继续", 3, "re", "review", "审查"), 7);
});
