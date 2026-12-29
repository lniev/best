import assert from "node:assert/strict";
import { test } from "node:test";
import { isConversationSearchKey } from "../../../../src/chat/_components/conversation-search";

const mac = {
  key: "k",
  ctrlKey: false,
  metaKey: true,
  shiftKey: false,
  altKey: false,
  defaultPrevented: false,
  repeat: false,
  isComposing: false,
  keyCode: 75,
};
const windows = { ...mac, key: "K", ctrlKey: true, metaKey: false };

test("uses only the native search chord on each marked desktop", () => {
  assert.equal(isConversationSearchKey("darwin", mac), true);
  assert.equal(isConversationSearchKey("win32", windows), true);
  assert.equal(isConversationSearchKey("darwin", windows), false);
  assert.equal(isConversationSearchKey("win32", mac), false);
  for (const platform of [undefined, "linux"]) {
    assert.equal(isConversationSearchKey(platform, mac), false);
    assert.equal(isConversationSearchKey(platform, windows), false);
  }
});

test("leaves composition, handled events and other shortcuts untouched", () => {
  for (const change of [
    { isComposing: true },
    { keyCode: 229 },
    { repeat: true },
    { defaultPrevented: true },
    { shiftKey: true },
    { altKey: true },
    { ctrlKey: true, metaKey: true },
    { ctrlKey: false, metaKey: false },
    { key: "x" },
  ]) {
    assert.equal(
      isConversationSearchKey("darwin", { ...mac, ...change }),
      false,
    );
    assert.equal(
      isConversationSearchKey("win32", { ...windows, ...change }),
      false,
    );
  }
});
