import assert from "node:assert/strict";
import { test } from "node:test";
import { PLUGIN_PACKAGE_LIMITS as limits } from "@best/contracts";
import { readDirectory } from "../../../../src/_lib/plugin-import/directory";

const manifest = JSON.stringify({
  schemaVersion: 1,
  id: "example",
  name: "测试",
  packageVersion: "1.0.0",
  views: [
    {
      id: "main",
      surface: "workspace",
      kind: "page",
      source: { type: "bundle", path: "ui/index.html" },
    },
  ],
});
const page =
  '<link rel="stylesheet" href="./style.css"><p>测试</p><script src="app.js"></script>';
const css = "p{color:blue}";
const script = 'throw Error("never evaluate")';

function files() {
  const reads: string[] = [];
  function entry(
    path: string,
    text = "sample",
    name = path.split("/").at(-1)!,
  ) {
    const file = new File([text], name);
    Object.defineProperty(file, "webkitRelativePath", { value: path });
    const slice = file.slice.bind(file);
    file.slice = (start, end) => {
      reads.push(path);
      assert.equal(start, 0);
      assert.equal(end, file.size + 1);
      return slice(start, end);
    };
    return file;
  }
  const root = entry("示例 2/plugin.json", manifest);
  const html = entry("示例 2/ui/index.html", page);
  const js = entry("示例 2/ui/app.js", script);
  const style = entry("示例 2/ui/style.css", css);
  return { reads, entry, root, html, js, style, all: [js, style, html, root] };
}
const read = (files: File[]) =>
  readDirectory(files, new AbortController().signal);

test("reads only the manifest, named pages and their precise asset closure", async () => {
  const { reads, entry, root, html, js, all } = files();
  await assert.rejects(read([html, js]), { code: "missing" });
  assert.deepEqual(reads, []);
  await assert.rejects(read([root, js]), { code: "missing" });
  assert.deepEqual(reads.splice(0), ["示例 2/plugin.json"]);
  await assert.rejects(read([root, html, js]), { code: "missing" });
  assert.deepEqual(reads.splice(0), [
    "示例 2/plugin.json",
    "示例 2/ui/index.html",
  ]);
  for (const name of ["extra.js", "unused.html", "data.png", "app.css"]) {
    await assert.rejects(read([...all, entry("示例 2/ui/" + name)]), {
      code: "unused",
    });
    assert.deepEqual(reads.splice(0), [
      "示例 2/plugin.json",
      "示例 2/ui/index.html",
    ]);
  }
  const pack = await read(all);
  assert.deepEqual(reads, [
    "示例 2/plugin.json",
    "示例 2/ui/index.html",
    "示例 2/ui/app.js",
    "示例 2/ui/style.css",
  ]);
  assert.equal(pack.kind, "legacy");
  assert.equal(pack.sidebar, null);
  assert.deepEqual(
    pack.resources.map((r) => r.path),
    ["plugin.json", "ui/app.js", "ui/index.html", "ui/style.css"],
  );
});

test("refuses extra roots, path aliases, hidden files, directory conflicts and program paths before any read", async () => {
  const { reads, entry, all } = files();
  for (const file of [
    entry("other/ui/a.js"),
    entry("示例 2/plugin.json"),
    entry("示例 2/ui/APP.js"),
    entry("示例 2/ui/app.js/x.js"),
    entry("示例 2/ui//x.js"),
    entry("示例 2/ui/./a.js"),
    entry("示例 2/ui/../app.js"),
    entry("示例 2/ui/a%2fb.js"),
    entry("示例 2/ui/.hidden.js"),
    entry("示例 2/ui/main.js", "ok", "a.js"),
    entry("示例 2/ui/a\\b.js"),
    entry("示例 2/services/app"),
    entry("示例 2/notes.txt"),
    entry("示例 2/ui/key.pem"),
    entry("示例 2/ui/run.command"),
    entry("示例 2/ui/app.exe"),
    entry("示例 2/ui/.DS_Store"),
    entry("示例 2/inner/plugin.json"),
    new File(["a"], "main.js"),
    {} as File,
  ])
    await assert.rejects(read([...all, file]));
  for (const root of [
    ".",
    "..",
    ".hidden",
    "C:",
    "/absolute",
    "bad\\name",
    "a%2fb",
    " ",
  ]) {
    await assert.rejects(read([entry(root + "/plugin.json", manifest)]));
  }
  await assert.rejects(
    read([...all, entry("示例 2/ui/A/one.js"), entry("示例 2/ui/a/two.js")]),
    { code: "duplicate" },
  );
  assert.deepEqual(reads, []);
});

test("refuses non-file metadata, sizes and over-budget selections without reading any bytes", async () => {
  const { entry, all, reads } = files();
  for (const [prop, value] of [
    ["kind", "directory"],
    ["isFile", false],
    ["isDirectory", true],
    ["isSymlink", true],
    ["isSymbolicLink", true],
    ["type", "inode/symlink"],
    ["size", 0],
    ["size", 1.5],
    ["size", NaN],
    ["size", limits.fileBytes + 1],
  ] as const) {
    await assert.rejects(
      read([
        ...all,
        Object.defineProperty(entry("示例 2/ui/extra.js"), prop, { value }),
      ]),
    );
  }
  await assert.rejects(read(Array(limits.files + 1).fill(all[0])), {
    code: "files",
  });
  await assert.rejects(
    read([entry("示例 2/plugin.json", "x".repeat(limits.manifestBytes + 1))]),
    { code: "size" },
  );
  await assert.rejects(
    read([
      ...all,
      ...["a", "b"].map((n) =>
        entry("示例 2/ui/" + n + ".js", "x".repeat(limits.fileBytes)),
      ),
    ]),
    { code: "size" },
  );
  assert.deepEqual(reads, []);
});

test("rejects truncated bytes, binary content, duplicate keys and malformed documents", async () => {
  const { entry, html, root, style, js } = files();
  const data = entry("示例 2/plugin.json", manifest);
  data.slice = () => new Blob(["{}"]);
  await assert.rejects(read([data]), { code: "integrity" });
  await assert.rejects(
    read([
      entry(
        "示例 2/plugin.json",
        manifest.replace('"id"', '"\\u0069d":"x","id"'),
      ),
    ]),
    { code: "key" },
  );
  await assert.rejects(
    read([
      root,
      entry(
        "示例 2/ui/index.html",
        '<script src="https://example.invalid/a.js"></script>',
      ),
    ]),
    { code: "path" },
  );
  await assert.rejects(
    read([root, html, style, entry("示例 2/ui/app.js", "\u0000")]),
    { code: "text" },
  );
  await assert.rejects(
    read([root, html, style, entry("示例 2/ui/app.js", "#!/bin/sh\nexit")]),
    { code: "text" },
  );
  await assert.rejects(
    read([
      root,
      html,
      js,
      entry("示例 2/ui/style.css", "/* password: private-marker */ p{}"),
    ]),
    { code: "sensitive" },
  );
});
