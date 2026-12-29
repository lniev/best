import { EditorState } from "@codemirror/state";
import type { EditorDocument } from "@best/contracts";
import { expect, it, vi } from "vitest";
import { createEditors } from "../../../../../src/renderer/src/editor/buffers";

it("preserves edits made during a save and keeps the loaded BOM and line ending", async () => {
  const pending = Promise.withResolvers<EditorDocument>();
  const original = { version: "v1", content: "\uFEFFfirst\r\n" };
  const write = vi.fn(() => pending.promise);
  const editors = createEditors(
    { readDocument: async () => original, saveDocument: write },
    vi.fn(),
  );
  editors.open("a", "file.ts");
  await Promise.resolve();
  const tab = editors.get("a", "file.ts")!;
  const buffer = tab.buffer!;
  editors.update(tab, buffer, EditorState.create({ doc: "next\n" }));
  const saving = editors.save(tab);
  expect(editors.saving("a")).toBe(true);
  const persisted = { version: "v2", content: "\uFEFFnext\r\n" };
  expect(write).toHaveBeenCalledWith({
    ...tab.request,
    content: persisted.content,
    version: original.version,
  });
  editors.update(tab, buffer, EditorState.create({ doc: "newer\n" }));
  await editors.save(tab);
  expect(write).toHaveBeenCalledTimes(1);
  pending.resolve(persisted);
  await saving;
  expect(editors.saving("a")).toBe(false);
  expect(editors.dirty("a")).toBe(true);
  editors.update(tab, buffer, EditorState.create({ doc: "next\n" }));
  expect(editors.dirty("a")).toBe(false);
});

it("drops stale reads on revocation even when the same project and path reopen", async () => {
  const pending = Promise.withResolvers<EditorDocument>();
  const readDocument = vi
    .fn(async () => ({ content: "new", version: "v2" }))
    .mockImplementationOnce(() => pending.promise);
  const change = vi.fn();
  const editors = createEditors(
    { readDocument, saveDocument: vi.fn() },
    change,
  );
  editors.open("a", "file.ts");
  editors.prune(new Set());
  editors.open("a", "file.ts");
  await Promise.resolve();
  change.mockClear();
  pending.resolve({ content: "old", version: "v1" });
  await pending.promise;
  editors.prune(new Set(["a"]));
  expect(editors.get("a", "file.ts")?.buffer?.source.doc.toString()).toBe(
    "new",
  );
  expect(change).not.toHaveBeenCalled();
});

it("consumes only a fresh link navigation and never discards a dirty editor", async () => {
  const editors = createEditors(
    {
      readDocument: async () => ({ content: "disk", version: "v1" }),
      saveDocument: vi.fn(),
    },
    vi.fn(),
  );
  editors.open("a", "file.ts");
  await Promise.resolve();
  const tab = editors.get("a", "file.ts")!;
  const buffer = tab.buffer!;
  const draft = EditorState.create({ doc: "line\nunsaved" });
  editors.update(tab, buffer, draft);
  const link = { kind: "file", path: "file.ts", line: 2 } as const;
  expect(editors.consumeReveal(tab, buffer, link)).toBe(true);
  expect(editors.consumeReveal(tab, buffer, link)).toBe(false);
  expect(editors.consumeReveal(tab, buffer, { ...link, line: 1 })).toBe(true);
  expect(buffer.state).toBe(draft);
  expect(tab.dirty).toBe(true);
  editors.prune(new Set());
  expect(editors.consumeReveal(tab, buffer, link)).toBe(false);
});
