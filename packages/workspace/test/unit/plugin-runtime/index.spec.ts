import assert from "node:assert/strict";
import { test } from "node:test";
import { Script } from "node:vm";
import { validatePluginPackage, type PluginResources } from "@best/contracts";
import {
  createPluginRuntime,
  readPluginRuntimeStatus,
  type PackageTarget,
} from "../../../src/plugin-runtime";

const js = 'const value = "</script><input type=file>";';
const html = [
  '<link rel="stylesheet" href="./layout.css">',
  '<p id="out">&lt;script&gt;</p>',
  '<script src="./counter.js"></script>',
].join("");

async function fixture() {
  const manifest = {
    schemaVersion: 1,
    id: "runtime-fixture",
    name: "运行测试",
    packageVersion: "1.0.0",
    views: ["first", "second"].map((id) => ({
      id,
      kind: "page",
      surface: "workspace",
      source: { type: "bundle", path: "ui/" + id + ".html" },
    })),
  };
  const input = Object.entries({
    "plugin.json": JSON.stringify(manifest),
    "ui/first.html": html,
    "ui/second.html":
      "<p>other-view</p><style>p { color: blue }</style><script>const second = 2</script>",
    "ui/layout.css": "p { color: green }",
    "ui/counter.js": js,
  }).map(([path, text]) => ({
    path,
    kind: "file" as const,
    bytes: Buffer.from(text),
  }));
  const pack = await validatePluginPackage(input);
  const target: PackageTarget = {
    userId: 101,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    version: 3,
    viewId: "first",
    packageDigest: pack.digest,
  };
  const resources: PluginResources = {
    ...target,
    files: input.map(({ path, bytes }) => ({
      path,
      base64: bytes.toString("base64"),
    })),
  };
  return { target, resources, signal: new AbortController().signal };
}

function payload(document: string) {
  const pair = document.match(
    /<script type="application\/json">([^<]+)<\/script><script nonce="(\w+)">([\s\S]*)<\/script>/,
  );
  assert.ok(pair);
  new Script(pair[3]);
  assert.doesNotMatch(
    pair[3],
    /innerHTML|eval\(|new Function|other-view|type=file/,
  );
  return { data: JSON.parse(pair[1]), nonce: pair[2], renderer: pair[3] };
}

test("projects only the authorized legacy page and keeps package strings inert", async () => {
  const args = await fixture();
  const doc = await createPluginRuntime(args);
  assert.doesNotMatch(
    doc.html,
    /other-view|runtime-fixture|plugin\.json|<input|ui\/counter\.js/,
  );
  for (const value of [
    args.target.packageDigest,
    args.target.installationId,
    args.target.revisionId,
  ])
    assert.equal(doc.html.includes(value), false);
  assert.equal(doc.html.match(/<\/script>/gi)?.length, 2);
  const { data, nonce, renderer } = payload(doc.html);
  assert.deepEqual(data.scripts, [js]);
  assert.deepEqual(data.styles, ["p { color: green }"]);
  assert.deepEqual(data.nodes[0].children, ["<script>"]);
  assert.match(
    doc.desktopPolicy,
    /sandbox allow-scripts; frame-ancestors 'none'/,
  );
  assert.ok(doc.desktopPolicy.includes("script-src 'nonce-" + nonce + "'"));
  assert.ok(doc.html.includes("connect-src 'none'"));
  assert.ok(doc.html.includes("worker-src blob:"));
  assert.doesNotMatch(doc.desktopPolicy, /allow-same-origin|unsafe-|https?:/);
  const next = await createPluginRuntime({
    ...args,
    target: { ...args.target, viewId: "second" },
    resources: { ...args.resources, viewId: "second" },
  });
  const other = payload(next.html);
  assert.equal(other.renderer, renderer);
  assert.notEqual(other.nonce, nonce);
  assert.notEqual(next.instanceId, doc.instanceId);
  assert.deepEqual(other.data.scripts, ["const second = 2"]);
  assert.deepEqual(other.data.styles, ["p { color: blue }"]);
  assert.doesNotMatch(next.html, /type=file|color: green/);
});

test("rejects mismatched users, installations, revisions, versions, views and digests", async () => {
  const args = await fixture();
  const changes: PackageTarget = {
    userId: 102,
    installationId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    version: 4,
    viewId: "second",
    packageDigest: "0".repeat(64),
  };
  for (const [key, value] of Object.entries(changes)) {
    await assert.rejects(
      createPluginRuntime({
        ...args,
        resources: { ...args.resources, [key]: value },
      }),
      /插件资源或授权校验失败/,
    );
  }
  for (const change of [
    { viewId: "not-declared" },
    { packageDigest: "0".repeat(64) },
  ])
    await assert.rejects(
      createPluginRuntime({
        ...args,
        target: { ...args.target, ...change },
        resources: { ...args.resources, ...change },
      }),
    );
});

test("rejects missing, substituted, non-canonical and extra transfer data without reflecting it", async () => {
  const args = await fixture();
  const { files } = args.resources;
  const replace = (base64: string) => [
    ...files.slice(0, -1),
    { ...files.at(-1)!, base64 },
  ];
  for (const mutation of [
    { files: files.slice(0, -1) },
    { files: replace(btoa("const substituted = 1")) },
    { files: replace("AB==") },
    { files: replace("not-base64!") },
    { files: [...files, files[1]] },
    { url: "untrusted" },
  ]) {
    await assert.rejects(
      createPluginRuntime({
        ...args,
        resources: { ...args.resources, ...mutation },
      }),
      { message: "插件资源或授权校验失败" },
    );
  }
});

test("a superseded target cannot mount after the digest finishes", async () => {
  const args = await fixture();
  const target = { ...args.target };
  const opening = createPluginRuntime({ ...args, target });
  target.revisionId = crypto.randomUUID();
  await assert.rejects(opening, /插件资源或授权校验失败/);
});

test("abort wins before parsing or during asynchronous integrity checks", async () => {
  const args = await fixture();
  const controller = new AbortController();
  const opening = createPluginRuntime({ ...args, signal: controller.signal });
  controller.abort();
  await assert.rejects(opening, { name: "AbortError" });
  await assert.rejects(
    createPluginRuntime({
      ...args,
      signal: controller.signal,
      resources: null,
    }),
    { name: "AbortError" },
  );
});

test("status decoding accepts only exact messages of this document instance", async () => {
  const args = await fixture();
  const first = await createPluginRuntime(args);
  const second = await createPluginRuntime(args);
  const { data } = payload(first.html);
  for (const state of [
    "ready",
    "blocked",
    "failed",
    "timeout",
    "unsupported",
  ]) {
    const value = data.prefix + state;
    assert.equal(readPluginRuntimeStatus(first.instanceId, value), state);
    assert.equal(readPluginRuntimeStatus(second.instanceId, value), null);
  }
  for (const value of [
    null,
    {},
    [data.prefix + "ready"],
    "ready",
    data.prefix + "ready\n",
    data.prefix + "openExternal",
  ])
    assert.equal(readPluginRuntimeStatus(first.instanceId, value), null);
});
