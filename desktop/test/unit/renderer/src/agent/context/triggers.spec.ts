import { expect, it } from "vitest";
import {
  filterCommands,
  triggerAt,
} from "../../../../../../src/renderer/src/agent/context/triggers";

it("interprets mentions in Chinese prose without stealing emails or package versions", () => {
  for (const literal of [
    "hello@example.com",
    "pnpm@11",
    "图片/notes@2x",
    "@src 已完成",
  ])
    expect(triggerAt(literal, literal.length)).toBeNull();
  const text = "请检查@assets/图标@2x";
  expect(triggerAt(text, text.length)).toMatchObject({
    type: "mention",
    query: "assets/图标@2x",
    start: 3,
  });
  expect(triggerAt(text, 4, 7)).toBeNull();
});

it("suggests draft-leading commands by label or command and leaves paths alone", () => {
  expect(triggerAt("/re", 3)).toMatchObject({ type: "command", query: "re" });
  for (const path of ["/src/prices.ts", "see /root", "https://example.com"])
    expect(triggerAt(path, path.length)).toBeNull();
  const commands = [
    { name: "review", label: "代码审查" },
    { name: "clear", label: "清空草稿" },
  ];
  expect(filterCommands(commands, "审查")).toEqual([commands[0]]);
  expect(filterCommands(commands, "CLE")).toEqual([commands[1]]);
});
