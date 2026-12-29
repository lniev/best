import assert from "node:assert/strict";
import { test } from "node:test";
import type { CloudFile } from "../../../../../src/chat/_components/file-library/api";
import {
  decodeDataUrl,
  matchesFile,
  saveLibraryFile,
} from "../../../../../src/chat/_components/file-library/api";

type SaveApi = Parameters<typeof saveLibraryFile>[1];

function countingFetcher() {
  let calls = 0;
  const api: SaveApi = {
    async getCloudFile() {
      calls += 1;
      return { name: "note.txt", kind: "text", text: "hi" };
    },
  };
  return { api, calls: () => calls };
}

const now = new Date().toISOString();
const file = (name: string, kind: CloudFile["kind"]): CloudFile => ({
  id: crypto.randomUUID(),
  name,
  kind,
  sizeBytes: 1,
  createdAt: now,
  lastUsedAt: now,
});
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

test("matchesFile 仅匹配同名同 kind 的有效附件", () => {
  assert.equal(
    matchesFile(file("note.txt", "text"), {
      name: "note.txt",
      kind: "text",
      text: "hi",
    }),
    true,
  );
  assert.equal(
    matchesFile(file("pic.png", "image"), {
      name: "pic.png",
      kind: "image",
      data: png,
    }),
    true,
  );
  assert.equal(
    matchesFile(file("note.txt", "text"), {
      name: "other.txt",
      kind: "text",
      text: "hi",
    }),
    false,
  );
  assert.equal(
    matchesFile(file("note.txt", "text"), {
      name: "note.txt",
      kind: "image",
      data: png,
    }),
    false,
  );
  assert.equal(
    matchesFile(file("pic.png", "image"), {
      name: "pic.png",
      kind: "image",
      data: "data:image/png;base64,abc",
    }),
    false,
  );
  assert.equal(
    matchesFile(file("note.txt", "text"), {
      name: "note.txt",
      kind: "text",
      text: "hi",
      script: "<script>",
    }),
    false,
  );
  assert.equal(
    matchesFile(file("pic.png", "image"), {
      name: "pic.png",
      kind: "image",
      data: png,
      extra: 1,
    }),
    false,
  );
});

test("decodeDataUrl 保留原始 MIME 与字节并拒绝 SVG", async () => {
  const blob = decodeDataUrl(png);
  assert.equal(blob.type, "image/png");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(
    [...bytes.slice(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );
  assert.deepEqual(
    bytes,
    Uint8Array.from(Buffer.from(png.split(",")[1], "base64")),
  );
  assert.throws(() =>
    decodeDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="),
  );
  assert.throws(() => decodeDataUrl("https://evil.test/a.svg"));
});

test("saveLibraryFile 拒绝已中止或未授权的下载，且不发起 getCloudFile", async () => {
  const { api, calls } = countingFetcher();

  const aborted = new AbortController();
  aborted.abort();
  assert.equal(
    await saveLibraryFile(
      file("note.txt", "text"),
      api,
      aborted.signal,
      () => true,
    ),
    false,
  );
  assert.equal(
    await saveLibraryFile(
      file("note.txt", "text"),
      api,
      new AbortController().signal,
      () => false,
    ),
    false,
  );
  assert.equal(calls(), 0);
});

test("native saver uses only the file id and never fetches the cloud file", async () => {
  const saved: string[] = [];
  const globals = globalThis as {
    window?: unknown;
  };
  const previousWindow = globals.window;
  const { api, calls } = countingFetcher();
  globals.window = {
    location: { origin: "https://best.test" },
    bestCloudFiles: {
      async save(id: string) {
        saved.push(id);
        return true;
      },
    },
  };
  try {
    const target = file("note.txt", "text");
    assert.equal(
      await saveLibraryFile(
        target,
        api,
        new AbortController().signal,
        () => true,
      ),
      true,
    );
    assert.deepEqual(saved, [target.id]);
    assert.equal(calls(), 0);
    // Native path still guards abort and revocation before saving.
    assert.equal(
      await saveLibraryFile(
        target,
        api,
        new AbortController().signal,
        () => false,
      ),
      false,
    );
    assert.equal(saved.length, 1);
  } finally {
    if (previousWindow === undefined) delete globals.window;
    else globals.window = previousWindow;
  }
});
