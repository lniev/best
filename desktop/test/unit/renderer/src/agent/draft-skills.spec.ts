import { it, expect } from "vitest";
import { draftSkills } from "../../../../../src/renderer/src/agent/draft-skills";

const row = {
  id: "1",
  revision: "a",
  name: "周报",
  slug: "weekly",
  description: "撰写周报",
  sources: ["本机"],
  autoTrigger: true,
};
const prompt = "撰写周报";

it("draftSkills manual, stale, skip, and automatic paths", () => {
  expect(
    draftSkills("one", prompt, [row], { owner: "one", manual: row }).fields,
  ).toEqual({ skill: { id: "1", revision: "a" } });
  expect(
    draftSkills("one", prompt, [row], { owner: "one", manual: row }).automatic,
  ).toBeUndefined();
  expect(
    draftSkills("one", prompt, [row], {
      owner: "one",
      manual: { ...row, revision: "b" },
    }).stale,
  ).toBe(true);
  expect(
    draftSkills("one", prompt, [{ ...row, enabled: false }], {
      owner: "one",
      manual: row,
    }).stale,
  ).toBe(true);
  expect(
    draftSkills("two", prompt, [row], { owner: "one", manual: row }).manual,
  ).toBeUndefined();
  const skipped = draftSkills("one", "随便", [row], {
    owner: "one",
    skip: true,
  });
  expect(skipped.fields).toEqual({ skipAutoSkills: true });
  expect(skipped.suggestions).toEqual([]);
  expect(skipped.automatic).toBeUndefined();
  expect(
    draftSkills("two", prompt, [row], { owner: "one", skip: true }).automatic,
  ).toBe(row);
  expect(
    draftSkills("one", prompt, [{ ...row, autoTrigger: false }], undefined)
      .suggestions,
  ).toEqual([{ ...row, autoTrigger: false }]);
  expect(
    draftSkills("one", prompt, [{ ...row, autoTrigger: false }], undefined)
      .automatic,
  ).toBeUndefined();
  expect(
    draftSkills("one", prompt, [{ ...row, enabled: false }], undefined)
      .suggestions,
  ).toEqual([]);
});
