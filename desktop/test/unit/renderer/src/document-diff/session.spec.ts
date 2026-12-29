import { setImmediate as tick } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
  createViewSession,
  type DiffViewHost,
  type DisplayPage,
} from "../../../../../src/renderer/src/document-diff/session";

const first: DisplayPage = {
  header: {
    changes: 1,
    originalLines: 0,
    revisionLines: 1,
    originalChangedLines: 0,
    revisionChangedLines: 1,
  },
  rows: [
    {
      change: 1,
      original: { after: 0, count: 0 },
      revision: { after: 0, count: 1 },
      side: "revision",
      line: 1,
      kind: "insert",
      continued: false,
      text: "头",
      ending: null,
    },
  ],
  hasNext: true,
};
const last: DisplayPage = {
  ...first,
  rows: [{ ...first.rows[0], continued: true, text: "尾", ending: "none" }],
  hasNext: false,
};

function setup() {
  const controller = new AbortController();
  const read = vi.fn<DiffViewHost["read"]>().mockResolvedValue(first);
  const saveAs = vi.fn<DiffViewHost["saveAs"]>().mockResolvedValue("saved");
  const back = vi.fn();
  const view = createViewSession({ signal: controller.signal, read, saveAs, back }, (clear) =>
    clear(),
  );
  return { controller, read, saveAs, back, view };
}

it("opens once across a development remount and rereads only adjacent available pages", async () => {
  const { view, read, saveAs } = setup();
  const notify = vi.fn();
  view.subscribe(notify)();
  const stop = view.subscribe(notify);
  await tick();
  view.move("previous");
  read.mockResolvedValueOnce(last);
  const next = view.move("next");
  expect(view.snapshot()).toEqual({ status: "loading" });
  view.move("next");
  await view.saveAs();
  await next;
  expect(view.snapshot()).toMatchObject({ status: "ready", number: 2, page: last });
  view.move("next");
  await view.move("previous");
  expect(read.mock.calls).toEqual([["first"], ["next"], ["previous"]]);
  expect(saveAs).not.toHaveBeenCalled();
  expect(view.snapshot()).toMatchObject({ status: "ready", number: 1, page: first });
  stop();
  expect(view.snapshot()).toEqual({ status: "expired" });
});

it.each(["return", "revoke", "unmount"])("discards late reads on %s", async (reason) => {
  const { controller, read, view, saveAs, back } = setup();
  const stop = view.subscribe(vi.fn());
  await tick();
  let release!: (page: DisplayPage) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = view.move("next");
  if (reason === "revoke") controller.abort();
  if (reason === "return") {
    view.back();
    view.back();
  }
  if (reason === "unmount") stop();
  expect(view.snapshot()).toEqual({ status: "expired" });
  release(last);
  await pending;
  await view.saveAs();
  view.move("previous");
  expect(view.snapshot()).toEqual({ status: "expired" });
  expect(read).toHaveBeenCalledTimes(2);
  expect(saveAs).not.toHaveBeenCalled();
  expect(back).toHaveBeenCalledTimes(Number(reason === "return"));
  stop();
});

it("refuses an expired opening and clears a visible page synchronously on revocation", async () => {
  for (const expired of [true, false]) {
    const { controller, view, read } = setup();
    if (expired) controller.abort();
    const stop = view.subscribe(vi.fn());
    await tick();
    expect(read).toHaveBeenCalledTimes(expired ? 0 : 1);
    if (!expired) expect(view.snapshot().status).toBe("ready");
    controller.abort();
    expect(view.snapshot()).toEqual({ status: "expired" });
    stop();
  }
});

it("sends an argument-free, single save intent and drops its completion on clear", async () => {
  const { controller, view, read, saveAs } = setup();
  const stop = view.subscribe(vi.fn());
  await tick();
  const saving = view.saveAs();
  view.move("next");
  void view.saveAs();
  expect(view.snapshot()).toMatchObject({ save: "pending" });
  expect(saveAs.mock.calls).toEqual([[]]);
  expect(read).toHaveBeenCalledTimes(1);
  controller.abort();
  await saving;
  expect(view.snapshot()).toEqual({ status: "expired" });
  stop();
});

it("preserves a valid view on cancellation and never retries an uncertain save", async () => {
  const { view, read, saveAs } = setup();
  saveAs.mockResolvedValueOnce("cancelled").mockRejectedValueOnce(new Error("private"));
  const stop = view.subscribe(vi.fn());
  await tick();
  await view.saveAs();
  expect(view.snapshot()).toMatchObject({ status: "ready", save: "cancelled", page: first });
  await view.saveAs();
  read.mockResolvedValueOnce(last);
  await view.move("next");
  await view.saveAs();
  expect(view.snapshot()).toMatchObject({ status: "ready", save: "unknown", page: last });
  expect(saveAs).toHaveBeenCalledTimes(2);
  stop();
});

it("does not turn a rejected read or an incomplete page into no differences", async () => {
  for (const rejected of [true, false]) {
    const { view, read } = setup();
    if (rejected) read.mockRejectedValue(new Error("private"));
    else read.mockResolvedValue({ ...first, rows: [] });
    const stop = view.subscribe(vi.fn());
    await tick();
    expect(view.snapshot()).toEqual({ status: "failed" });
    stop();
  }
});
