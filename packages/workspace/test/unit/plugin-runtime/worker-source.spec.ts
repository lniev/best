import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { workerSource } from "../../../src/plugin-runtime/worker-source";

// Exercise the fixed bootstrap and synthetic events only. This VM is not a
// security boundary and never receives installed packages or user scripts.
function setup() {
  const replies: string[] = [];
  const port = {
    onmessage: undefined as ((event: { data: unknown[] }) => void) | undefined,
    postMessage(value: string) {
      replies.push(value);
    },
  };
  const peer = {};
  let transferred = false;
  const context = createContext({
    self: {
      origin: "null",
      postMessage(message: string, ports: unknown[]) {
        transferred =
          message === "port" && ports.length === 1 && ports[0] === peer;
      },
    },
    MessageChannel: class {
      port1 = port;
      port2 = peer;
    },
  });
  const rows = [
    ["input", "", "", "input"],
    ["out", "", "0", ""],
    ["clear", "", "", "click"],
  ];
  runInContext(workerSource + "(" + JSON.stringify(rows) + ")", context);
  assert.equal(transferred, true);
  function dispatch(...data: unknown[]) {
    port.onmessage!({ data });
    return JSON.parse(replies.shift()!);
  }
  return { context, replies, dispatch };
}

test("flushes setup after the first handshake, then one batch per event", () => {
  const { context, replies, dispatch } = setup();
  runInContext(
    'const box = self.document.querySelector("#input");' +
      'const out = self.document.getElementById("out");' +
      'out.textContent = "0";' +
      'box.addEventListener("input", e => { out.textContent = Array.from(e.target.value).length });' +
      'self.document.getElementById("clear").addEventListener("click", () => {box.value="";out.textContent=0});',
    context,
  );
  assert.equal(replies.length, 0);
  assert.deepEqual(dispatch(1, "start", "", ""), [1, [["text", "out", "0"]]]);
  assert.deepEqual(dispatch(2, "input", "input", "字🌻\nA"), [
    2,
    [["text", "out", "4"]],
  ]);
  assert.deepEqual(dispatch(3, "click", "clear", ""), [
    3,
    [
      ["value", "input", ""],
      ["text", "out", "0"],
    ],
  ]);
  assert.deepEqual(dispatch(4, "ping", "", ""), [4, []]);
});

test("invalid operations and oversized batches stop the worker protocol", () => {
  for (const source of [
    'el.value = "not an input"',
    'el.addEventListener("load", () => {})',
    'el.textContent = "a".repeat(131073)',
    'for(let n=0;n<129;n++) el.textContent = "a"',
    'for(let n=0;n<3;n++) el.textContent = "a".repeat(100000)',
  ]) {
    const { context, replies } = setup();
    assert.throws(() =>
      runInContext(
        'const el=self.document.getElementById("out");' + source,
        context,
      ),
    );
    assert.deepEqual(replies, [""]);
  }
});

test("no unsolicited updates between events", () => {
  const { context, dispatch, replies } = setup();
  dispatch(1, "start", "", "");
  assert.throws(() =>
    runInContext(
      'self.document.getElementById("out").textContent="late"',
      context,
    ),
  );
  assert.deepEqual(replies, [""]);
});

function boot(sdk: boolean) {
  const replies: string[][] = [[], []];
  const turns: (() => void)[] = [];
  const channels: { onmessage?: (event: { data: unknown[] }) => void }[] = [];
  let count = 0;
  const context = createContext({
    self: {
      origin: "null",
      setTimeout(fn: () => void) {
        turns.push(fn);
      },
      postMessage(_label: string, ports: unknown[]) {
        count = ports.length;
      },
    },
    MessageChannel: class {
      port1 = {
        onmessage: undefined,
        postMessage: (text: string) => replies[this.index].push(text),
      };
      port2 = {};
      index = channels.push(this.port1) - 1;
    },
  });
  const run = (source: string) => runInContext(source, context);
  run(workerSource + '([["out","","",""]],' + sdk + ")");
  return {
    replies,
    count,
    run,
    dispatch(...data: unknown[]) {
      channels[0].onmessage!({ data });
    },
    flush() {
      turns.shift()!();
    },
  };
}

test("only SDK workers have a single text endpoint and microtask writes use one bounded batch", async () => {
  const plain = boot(false);
  assert.equal(plain.count, 1);
  assert.equal(plain.run("self.__bestViewV1"), undefined);
  const f = boot(true);
  assert.equal(f.count, 2);
  assert.equal(
    f.run("Object.keys(self.__bestViewV1).sort().join()"),
    "listen,send",
  );
  f.run(
    'const out=self.document.getElementById("out"); self.__bestViewV1.listen(async value=>{await Promise.resolve();out.textContent=value});self.__bestViewV1.send("request")',
  );
  assert.deepEqual(f.replies[1], ["request"]);
  f.dispatch(1, "sdk", "", "response");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.replies[0].length, 0);
  f.flush();
  assert.deepEqual(JSON.parse(f.replies[0][0]), [
    1,
    [["text", "out", "response"]],
  ]);
  assert.throws(() => f.run('out.textContent="unsolicited"'));
});
test("a second listener, transferred object or oversized local text stops the worker", () => {
  for (const input of [
    "listen(()=>{})",
    "send({})",
    'send("x".repeat(32769))',
  ]) {
    const f = boot(true);
    f.run("self.__bestViewV1.listen(()=>{})");
    assert.throws(() => f.run("self.__bestViewV1." + input));
    assert.deepEqual(f.replies, [[""], []]);
  }
});
