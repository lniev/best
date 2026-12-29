import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudAttachment } from "@best/contracts";
import {
  attachmentPayload,
  copyAttachment,
  libraryAttachmentId,
  markLibraryAttachment,
  withoutLibraryFile,
} from "../../../../src/chat/_lib/library-attachments";

const text = (name: string, body: string): CloudAttachment => ({
  kind: "text",
  name,
  text: body,
});

test("assembles raw text and library references while carrying only file ids", () => {
  const rawA = text("raw-a.txt", "RAW-A-BODY");
  const rawB = text("raw-b.txt", "RAW-B-BODY");
  const libA = markLibraryAttachment(text("lib-a.txt", "LIB-A-BODY"), "file-a");
  const libB = markLibraryAttachment(text("lib-b.txt", "LIB-B-BODY"), "file-b");

  const payload = attachmentPayload([rawA, libA, rawB, libB]);

  // Raw items keep their full content; the request carries only ids for files.
  assert.deepEqual(payload.attachments, [rawA, rawB]);
  assert.deepEqual(payload.fileRefs, [
    { fileId: "file-a", index: 1 },
    { fileId: "file-b", index: 3 },
  ]);
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes("LIB-A-BODY"));
  assert.ok(!serialized.includes("LIB-B-BODY"));
});

test("copies keep the library id and removal retains true indexes", () => {
  const raw = text("raw.txt", "RAW");
  const libA = markLibraryAttachment(text("lib-a.txt", "LIB-A"), "file-a");
  const libB = markLibraryAttachment(text("lib-b.txt", "LIB-B"), "file-b");
  const libC = markLibraryAttachment(text("lib-c.txt", "LIB-C"), "file-c");

  const copied = [raw, libA, libB, libC].map(copyAttachment);
  assert.notEqual(copied[0], raw);
  assert.notEqual(copied[1], libA);

  // Remove the raw item: the library refs shift to their real positions.
  const withoutRaw = copied.filter((item) => item.name !== "raw.txt");
  assert.deepEqual(attachmentPayload(withoutRaw).fileRefs, [
    { fileId: "file-a", index: 0 },
    { fileId: "file-b", index: 1 },
    { fileId: "file-c", index: 2 },
  ]);

  // Remove the middle library item: remaining refs keep their ids and new indexes.
  const withoutMiddle = copied.filter((item) => item.name !== "lib-b.txt");
  assert.deepEqual(attachmentPayload(withoutMiddle), {
    attachments: [raw],
    fileRefs: [
      { fileId: "file-a", index: 1 },
      { fileId: "file-c", index: 2 },
    ],
  });
});

test("raw-only and library-only payloads omit empty fields", () => {
  const raw = text("raw.txt", "RAW");
  assert.deepEqual(attachmentPayload([raw]), { attachments: [raw] });
  const lib = markLibraryAttachment(text("lib.txt", "LIB"), "file-1");
  assert.deepEqual(attachmentPayload([lib]), {
    fileRefs: [{ fileId: "file-1", index: 0 }],
  });
  assert.deepEqual(attachmentPayload([]), {});
});

test("copied library attachments keep their id through removal", () => {
  const original = markLibraryAttachment(text("same.txt", "LIB"), "file-1");
  const draftCopy = copyAttachment(original);
  assert.equal(libraryAttachmentId(draftCopy), "file-1");
  // The copy is what unsent drafts hold; dropping the id keeps the copy gone.
  assert.equal(withoutLibraryFile([draftCopy], "file-1"), undefined);
  // The id is matched exactly, never by filename.
  assert.deepEqual(withoutLibraryFile([draftCopy], "same.txt"), [draftCopy]);
});

test("withoutLibraryFile drops only the matching id, never names or local files", () => {
  const localSameName = text("note.txt", "LOCAL");
  const localOther = text("other.txt", "LOCAL-OTHER");
  const libA = markLibraryAttachment(text("note.txt", "LIB-A"), "file-a");
  const libB = markLibraryAttachment(text("keep.txt", "LIB-B"), "file-b");
  const libACopy = copyAttachment(libA);

  // Local attachment named like the deleted library file is preserved.
  const remaining = withoutLibraryFile(
    [localSameName, libA, localOther, libB, libACopy],
    "file-a",
  );
  assert.deepEqual(remaining, [localSameName, localOther, libB]);

  // Deleting by filename must not touch a library item or a local one.
  const byName = withoutLibraryFile([localSameName, libB], "note.txt");
  assert.deepEqual(byName, [localSameName, libB]);

  // Unrelated input is returned unchanged, and missing/empty drafts stay so.
  const same = withoutLibraryFile([libB], "file-x");
  assert.equal(same?.[0], libB);
  assert.equal(withoutLibraryFile(undefined, "file-a"), undefined);
  assert.equal(withoutLibraryFile([], "file-a"), undefined);
});
