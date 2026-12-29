import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginAppFieldsSchema } from "@best/contracts";
import { z } from "zod";
import {
  accepts,
  match,
  readJSON,
} from "../../../src/plugin-app-host/validation";

const form = pluginAppFieldsSchema.parse({
  type: "object",
  additionalProperties: false,
  properties: {
    date: { type: "string", format: "date-time" },
    count: { type: "integer", minimum: 1, maximum: 3 },
    labels: {
      type: "array",
      minItems: 1,
      maxItems: 2,
      items: { type: "string", enum: ["one", "two"] },
    },
  },
  required: ["date", "count", "labels"],
});
const valid = { date: "2026-12-25T00:00:00Z", count: 1, labels: ["one"] };

test("accepts only declared values without coercion or extra fields", () => {
  assert.ok(accepts(form, valid));
  for (const patch of [
    { date: "tomorrow" },
    { count: 0 },
    { count: 1.5 },
    { count: 4 },
    { count: "1" },
    { extra: true },
    { labels: [] },
    { labels: ["wrong"] },
    { labels: ["one", "one", "two"] },
  ]) {
    assert.equal(accepts(form, { ...valid, ...patch }), false);
  }
  assert.equal(accepts(form, { date: valid.date, count: 1 }), false);
});

test("checks exact JSON structure while preserving order only for arrays", () => {
  assert.ok(match(valid, { labels: ["one"], count: 1, date: valid.date }));
  assert.ok(!match({ a: [1, 2] }, { a: [2, 1] }));
  assert.ok(!match([1], { "0": 1 }));
});

test("counts raw reply bytes, rejects invalid UTF-8 and never returns a partial body", async () => {
  const requestId = crypto.randomUUID();
  const bytes = new TextEncoder().encode(
    JSON.stringify({ code: 0, data: "日历", message: "ok", requestId }),
  );
  const read = (data: Uint8Array<ArrayBuffer>, max: number) =>
    readJSON(
      new Response(data, { headers: { "x-request-id": requestId } }),
      z.string(),
      max,
      new AbortController().signal,
    );
  assert.equal(await read(bytes, bytes.length), "日历");
  await assert.rejects(read(bytes, bytes.length - 1));
  const bad = bytes.slice();
  bad[bad.indexOf(230)] = 255;
  await assert.rejects(read(bad, bytes.length));
});

test("cancels a blocked JSON reader when the request loses ownership", async () => {
  const stop = new AbortController();
  let calls = 0;
  const stream = new ReadableStream<Uint8Array>({
    cancel() {
      calls++;
    },
  });
  const work = readJSON(new Response(stream), z.null(), 1024, stop.signal);
  stop.abort();
  await assert.rejects(work);
  assert.equal(calls, 1);
});
