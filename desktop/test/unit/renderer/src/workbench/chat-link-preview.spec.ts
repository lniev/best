import { expect, it, vi } from "vitest";
import type { ChatLinkResult, LocalAgentBridge } from "@best/desktop-sdk";
import {
  chatLinkPreviews,
  formatBytesOneDecimal,
} from "../../../../../src/renderer/src/workbench/chat-link-preview";

it("coalesces visible previews and drops outstanding results when switching projects", async () => {
  const gate = Promise.withResolvers<ChatLinkResult>();
  const chatLink = vi.fn<LocalAgentBridge["chatLink"]>(() => gate.promise);
  const reader = chatLinkPreviews({ chatLink }, "project");
  const disconnect = reader.connect();
  const first = reader.inspect("photo.png");
  expect(reader.inspect("photo.png")).toBe(first);
  const more = ["a", "b", "c", "d"].map(reader.inspect);
  expect(chatLink).toHaveBeenCalledTimes(4);
  expect(
    chatLink.mock.calls.every(
      ([call]) => call.op === "inspect" && call.projectId === "project",
    ),
  ).toBe(true);
  disconnect();
  gate.resolve({ kind: "image", path: "photo.png" });
  expect(await Promise.all([first, ...more])).toEqual(Array(5).fill(undefined));
  expect(chatLink).toHaveBeenCalledTimes(4);
});

it("allows a later retry after a miss and rounds document sizes at unit boundaries", async () => {
  const chatLink = vi
    .fn<LocalAgentBridge["chatLink"]>()
    .mockRejectedValueOnce(new Error("missing"))
    .mockResolvedValueOnce({
      kind: "document",
      path: "plan.pdf",
      bytes: 1048575,
    });
  const reader = chatLinkPreviews({ chatLink }, "project");
  expect(await reader.inspect("plan.pdf")).toBeUndefined();
  const doc = await reader.inspect("plan.pdf");
  expect(formatBytesOneDecimal(doc!.bytes!)).toBe("1.0 MB");
  expect(formatBytesOneDecimal(970)).toBe("970 B");
});
