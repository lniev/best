import assert from "node:assert/strict";
import test from "node:test";
import {
  actionError,
  approvalText,
  taskDisplay,
  viewMessage,
  type Task,
} from "../../../../src/_components/plugin-tasks/task-display";

const row: Task = {
  state: "running",
  taskId: "private-task",
  installationId: "private-app",
  seq: 7,
  operation: "math.squares",
  canRead: false,
  canOpen: true,
  canCancel: true,
};

test("uses reported progress including zero and never infers completion", () => {
  for (const percent of [undefined, NaN, Infinity, -1, 101])
    assert.equal(taskDisplay({ ...row, percent }).progress, undefined);
  for (const percent of [0, 25, 100]) {
    const view = taskDisplay({ ...row, percent });
    assert.equal(view.progress, percent);
    assert.equal(view.label, "正在处理");
  }
});

test("stopping, interruption and termination never offer repeated cancellation", () => {
  for (const state of ["queued", "running", "waiting_user"] as const) {
    assert.equal(taskDisplay({ ...row, state }).stoppable, true);
    assert.equal(
      taskDisplay({ ...row, state, canCancel: false }).stoppable,
      false,
    );
  }
  for (const state of [
    "cancelling",
    "cancelled",
    "interrupted",
    "failed",
    "succeeded",
  ] as const) {
    const view = taskDisplay({ ...row, state });
    assert.equal(view.stoppable, false);
    assert.equal(view.label === "已取消", state === "cancelled");
  }
});

test("expired results, missing permission and non-success cannot be opened or cleared", () => {
  const done = {
    ...row,
    state: "succeeded",
    result: "available",
    canRead: true,
  } as const;
  assert.equal(taskDisplay(done).readable, true);
  assert.equal(taskDisplay({ ...done, canOpen: false }).readable, true);
  for (const patch of [
    { state: "failed" },
    { canRead: false },
    { result: "expired" },
    { result: undefined },
  ] as const)
    assert.equal(taskDisplay({ ...done, ...patch }).readable, false);
  assert.match(taskDisplay({ ...done, result: "expired" }).note, /过期/);
  assert.match(taskDisplay({ ...done, canRead: false }).note, /权限/);
});

test("waiting for the user requires a current prompt, without displaying private identifiers", () => {
  const waiting = { ...row, state: "waiting_user" } as const;
  assert.match(taskDisplay(waiting).note, /权限/);
  const prompt = { id: "private-prompt", expiresAt: 1000 };
  const visible = taskDisplay({ ...waiting, prompt });
  assert.match(visible.note, /超时/);
  assert.doesNotMatch(JSON.stringify(visible), /private/);
});

const input = {
  installationId: "private-app",
  viewId: "private-view",
  operation: "math.squares",
  count: 24,
} as const;

test("launch and page changes cannot approve computation or disclose the view", () => {
  for (const kind of ["launch", "open"] as const) {
    const text = approvalText({ ...input, kind });
    assert.doesNotMatch(JSON.stringify(text), /24|private|math|开始计算/);
  }
  const text = approvalText({ ...input, kind: "call" });
  assert.match(text.detail, /24 项/);
  assert.match(text.detail, /平方/);
  assert.doesNotMatch(JSON.stringify(text), /private|math/);
});

test("unverified prompts offer no affirmative action", () => {
  for (const count of [0, 1.5, NaN, 10001, undefined])
    assert.equal(approvalText({ ...input, kind: "call", count }).action, null);
  assert.equal(
    approvalText({ ...input, kind: "call", operation: "reader.compare" })
      .action,
    null,
  );
  assert.equal(approvalText({ ...input, kind: "decide" }).action, null);
  assert.match(
    approvalText({ ...input, kind: "decide", allow: false }).action!,
    /拒绝/,
  );
  assert.match(
    approvalText({ ...input, kind: "decide", allow: true }).action!,
    /继续/,
  );
  assert.match(approvalText({ ...input, kind: "clear" }).detail, /无法再查看/);
  assert.match(approvalText({ ...input, kind: "cancel" }).detail, /应用请求/);
  assert.match(approvalText({ ...input, kind: "stop" }).action!, /停止/);
});

test("error messages use only known categories, never host or plugin payloads", () => {
  for (const error of [
    null,
    undefined,
    "private",
    new Error("private"),
    { code: "private" },
    { code: "DENIED", message: "private" },
  ])
    assert.doesNotMatch(actionError(error), /private|DENIED/);
  assert.match(actionError({ code: "ACCESS_REVOKED" }), /授权/);
  assert.match(actionError({ code: "RESULT_EXPIRED" }), /过期/);
  assert.match(actionError({ code: "TIMEOUT" }), /无法确认/);
  assert.match(actionError({ code: "UNSUPPORTED" }), /不支持/);
  assert.match(viewMessage.expired, /授权已失效.*权限/);
  assert.equal(viewMessage.displayed, "");
});
