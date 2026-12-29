import { expect, it } from "vitest";
import {
  attachmentIssue,
  readAttachment,
} from "../../../../../../src/renderer/src/agent/context/attachments";

it("reads UTF-8 text only and refuses hidden credentials, malformed images and binary payloads", async () => {
  expect(
    await readAttachment(new File(["项目说明"], "notes.md"), false),
  ).toEqual({ kind: "text", name: "notes.md", text: "项目说明" });
  await expect(readAttachment(new File(["123"], ".env"), true)).rejects.toThrow(
    "凭据",
  );
  await expect(
    readAttachment(new File(["123"], "keys.pem"), true),
  ).rejects.toThrow("凭据");
  await expect(
    readAttachment(new File(["plain"], "pic.png", { type: "image/png" }), true),
  ).rejects.toThrow("有效");
  await expect(
    readAttachment(new File([new Uint8Array([0, 255])], "raw"), false),
  ).rejects.toThrow("UTF-8");
  await expect(
    readAttachment(new File(["a".repeat(32769)], "large.md"), true),
  ).rejects.toThrow("32768");
});

it("enforces per-message budgets across files, images and editor selections", () => {
  const text = { kind: "text", name: "a.md", text: "a".repeat(30000) } as const;
  const selection = {
    kind: "selection",
    path: "src/a.ts",
    text: "b".repeat(30000),
    startLine: 1,
    endLine: 1,
  } as const;
  expect(attachmentIssue([text, selection], true)).toBeUndefined();
  expect(
    attachmentIssue([text, { ...selection, text: selection.text + "c" }], true),
  ).toContain("60000");
  const image = {
    kind: "image",
    name: "shot.png",
    data: "data:image/png;base64," + "A".repeat(5592406) + "==",
  } as const;
  expect(attachmentIssue([image, image], true)).toBeUndefined();
  expect(attachmentIssue([image], false)).toContain("不支持");
  expect(attachmentIssue([image, image, image], true)).toContain("8 MiB");
});
