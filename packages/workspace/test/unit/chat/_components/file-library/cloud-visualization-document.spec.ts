import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudGeneratedFile } from "@best/contracts";
import {
  isolatedDocument,
  previewSource,
} from "../../../../../src/chat/_components/file-library/cloud-visualization-document";

const html = "<h2>订阅概览</h2>";
const file: CloudGeneratedFile = {
  id: "a5748111-4e46-40e9-8000-000000000001",
  name: "overview.html",
  kind: "text",
  sizeBytes: new TextEncoder().encode(html).byteLength,
};
const attachment = { name: file.name, kind: "text", text: html };

test("inline preview requires an actual HTML text artifact with matching metadata and UTF-8 bytes", () => {
  assert.equal(previewSource(file, attachment), html);
  assert.equal(previewSource(file, { ...attachment, text: html + "x" }), undefined);
  assert.equal(previewSource(file, { ...attachment, name: "other.html" }), undefined);
  assert.equal(previewSource(file, { ...attachment, kind: "image" }), undefined);
  assert.equal(previewSource({ ...file, id: "../../x" }, attachment), undefined);
  const data = { ...file, name: "report.html.md" };
  assert.equal(previewSource(data, { ...attachment, name: data.name }), undefined);
});

test("model markup cannot break out of the nested srcdoc or select a different frame policy", () => {
  const input = '"></iframe><script>top.alert(1)</script><iframe src="https://example.invalid">&quot;';
  const doc = isolatedDocument(input);
  assert.equal(doc.match(/<iframe\b/g)?.length, 1);
  assert.equal(doc.match(/<\/iframe>/g)?.length, 1);
  assert.match(doc, /sandbox="" referrerpolicy="no-referrer"/);
  assert.match(doc, /script-src 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'/);
  assert.match(doc, /form-action 'none'/);
  assert.ok(!doc.includes("<script>"));
  assert.ok(!doc.includes("allow-scripts"));
  assert.match(doc, /&quot;&gt;&lt;\/iframe&gt;&lt;script&gt;/);
  assert.match(doc, /&amp;quot;/);
});
