import assert from "node:assert/strict";
import { test } from "node:test";
import type { PartMessage } from "@best/contracts";
import { hitIndex, partHits } from "../../../../src/chat/_components/message-find-model.ts";

const message = (id: string): PartMessage => ({
  id,
  role: "assistant",
  parts: [
    { type: "markdown", id: "body", text: "支付明细" },
    { type: "file", id: "file", name: "支付报告.csv" },
  ],
});

test("同一 Part ID 在不同消息中可以分别定位，前插旧历史后仍命中原消息", () => {
  const messages = [message("one"), message("two")];
  const hits = partHits(messages, "支付");
  const target = { messageId: "two", partId: "file" };
  assert.equal(hitIndex(hits, target), 3);
  assert.equal(hitIndex(hits, { partId: "file" }), 1);
  assert.equal(hitIndex(hits, { messageId: "two" }), 2);
  assert.equal(hitIndex(partHits([message("older"), ...messages], "支付"), target), 5);
  assert.equal(hitIndex(partHits([messages[0]], "支付"), target), 0);
});
