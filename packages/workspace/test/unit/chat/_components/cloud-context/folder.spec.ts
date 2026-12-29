import assert from "node:assert/strict";
import { test } from "node:test";
import {
  indexFolder,
  fileReference,
  directoryReference,
} from "../../../../../src/chat/_components/cloud-context/folder";
import { readAttachment } from "../../../../../src/chat/_components/cloud-context/attachments";

function sample(path: string, body: string) {
  const file = new File([body], path.split("/").at(-1)!, {
    type: "text/plain",
  });
  Object.defineProperty(file, "webkitRelativePath", { value: path });
  return file;
}

test("browser folder indexing uses names only and rejects private paths, traversal and other roots", () => {
  const listed = sample("demo/src/model.ts", "never read");
  Object.defineProperty(listed, "arrayBuffer", {
    value: () => assert.fail("listing read a file"),
  });
  const blocked = [
    "demo/.env",
    "demo/.git/config",
    "demo/src/secrets.json",
    "demo/key.pem",
    "demo/redirect.lnk",
    "demo/fixture.webloc",
    "demo/node_modules/lib.js",
    "demo/../secret.md",
    "/Users/work/doc.md",
    "other/readme.md",
  ];
  const catalog = indexFolder([
    listed,
    ...blocked.map((path) => sample(path, "private")),
  ]);
  assert.deepEqual([...catalog.files.keys()], ["demo/src/model.ts"]);
  assert.deepEqual(catalog.search("mdlt"), [
    { kind: "file", path: "demo/src/model.ts" },
  ]);
  assert.equal(catalog.search("src")[0].kind, "directory");
});

test("cloud references include just the selected relative path and file, or directory name alone", async () => {
  const path = "项目/示例/测试 模型.ts";
  const file = sample(path, "export const value=42");
  const catalog = indexFolder([
    file,
    sample("项目/示例/省略.ts", "not chosen"),
  ]);
  assert.equal(catalog.search("测试型")[0].path, path);
  assert.deepEqual(fileReference(path, await readAttachment(file, true)), {
    kind: "text",
    name: "测试 模型.ts",
    text: "文件路径：" + path + "\nexport const value=42",
  });
  assert.deepEqual(directoryReference("项目/示例"), {
    kind: "text",
    name: "示例",
    text: "目录路径：项目/示例/",
  });
});
