import assert from "node:assert/strict";
import test from "node:test";
import {
  readPage,
  type Page,
} from "../../../../src/_components/plugin-tasks/result-page";
import type { Actions } from "../../../../src/_components/plugin-tasks/task-display";

test("each forward and backward result read asks the host again with the current signal", async () => {
  const calls: unknown[] = [];
  const pages: Page[] = [];
  const { signal } = new AbortController();
  const actions: Pick<Actions, "readResult"> = {
    async readResult(query, actual) {
      assert.equal(actual, signal);
      calls.push(query);
      return query.cursor
        ? { items: [{ index: 2, square: 4 }] }
        : { items: [{ index: 1, square: 1 }], nextCursor: "next" };
    },
  };
  for (const cursor of [undefined, "next", undefined])
    await readPage(actions, "task", cursor, signal, (page) => pages.push(page));
  assert.deepEqual(calls, [
    { taskId: "task" },
    { taskId: "task", cursor: "next" },
    { taskId: "task" },
  ]);
  assert.equal(pages.length, 3);
  assert.deepEqual(pages[1], { data: { items: [{ index: 2, square: 4 }] } });
});

test("dismissal or a binding change drops late data and late errors even when transport ignores abort", async () => {
  for (const failed of [true, false]) {
    const request = new AbortController();
    let calls = 0;
    const actions = {
      async readResult() {
        calls++;
        await Promise.resolve();
        if (failed) throw new Error("internal");
        return { items: [{ index: 1, square: 1 }] };
      },
    };
    const read = () =>
      readPage(actions, "task", undefined, request.signal, () =>
        assert.fail("stale delivery"),
      );
    const inFlight = read();
    request.abort();
    await inFlight;
    await read();
    assert.equal(calls, 1);
  }
});

test("only recoverable result errors offer a fresh read, never show host details", async () => {
  for (const code of [
    "RESULT_EXPIRED",
    "DENIED",
    "STALE_CONTEXT",
    "ACCESS_REVOKED",
    "INVALID_REQUEST",
    "TIMEOUT",
    "NOT_READY",
  ]) {
    const pages: Page[] = [];
    await readPage(
      {
        async readResult() {
          throw { code, message: "private" };
        },
      },
      "task",
      "cursor",
      new AbortController().signal,
      (page) => pages.push(page),
    );
    const page = pages[0];
    assert.ok("error" in page);
    assert.doesNotMatch(page.error, /private|cursor/);
    assert.equal(
      page.retry,
      ["INVALID_REQUEST", "TIMEOUT", "NOT_READY"].includes(code),
    );
  }
});
