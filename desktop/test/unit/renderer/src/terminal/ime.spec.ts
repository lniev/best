import { expect, it } from "vitest";
import {
  createTerminalImeGuard,
  IME_CANDIDATE_GUARD_MS,
  IME_COMPOSITION_STALE_MS,
  type TerminalImeKeyEvent,
} from "../../../../../src/renderer/src/terminal/ime";

function key(overrides: Partial<TerminalImeKeyEvent> = {}): TerminalImeKeyEvent {
  return {
    type: "keydown",
    key: "a",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

function fixture(platform = "MacIntel") {
  let time = 1000;
  const guard = createTerminalImeGuard({ platform, now: () => time });
  return {
    guard,
    advance(ms: number) {
      time += ms;
    },
  };
}

it("lets every key reach the input method while composing", () => {
  const { guard } = fixture();
  guard.start();
  for (const event of [
    key({ key: " ", keyCode: 32, isComposing: true }),
    key({ key: "1", keyCode: 49, isComposing: true }),
    key({ key: "Enter", keyCode: 13, isComposing: true }),
    key({ key: "ArrowDown", keyCode: 40, isComposing: true }),
    key({ key: "a", keyCode: 65 }),
    key({ type: "keypress", key: " " }),
    key({ type: "keyup", key: "Enter" }),
    key({ type: "keydown", key: "Process", keyCode: 229, isComposing: true }),
  ]) {
    expect(guard.ownsKeyEvent(event)).toBe(true);
  }
});

it("passes ordinary keys to xterm when no composition is live", () => {
  const { guard } = fixture();
  for (const event of [
    key({ key: "a" }),
    key({ key: "Enter", keyCode: 13 }),
    key({ key: " ", keyCode: 32 }),
    key({ key: "1", keyCode: 49 }),
    key({ key: "ArrowDown", keyCode: 40 }),
    key({ key: "Backspace", keyCode: 8 }),
    key({ key: "v", ctrlKey: true }),
  ]) {
    expect(guard.ownsKeyEvent(event)).toBe(false);
  }
});

it("keeps an idle 229 keydown for xterm's diff tracking outside Windows", () => {
  const mac = fixture("MacIntel");
  const standalone = key({ key: "Process", keyCode: 229, isComposing: true });
  expect(mac.guard.ownsKeyEvent(standalone)).toBe(false);
  expect(mac.guard.ownsKeyEvent(key({ type: "keypress", key: "Process", keyCode: 229 }))).toBe(true);
  expect(mac.guard.ownsKeyEvent(key({ type: "keyup", key: "Process", keyCode: 229 }))).toBe(true);
  const windows = fixture("Win32");
  expect(windows.guard.ownsKeyEvent(standalone)).toBe(true);
});

it("absorbs the candidate keypress and keyup that follow a composing keydown", () => {
  const { guard, advance } = fixture();
  guard.start();
  expect(guard.ownsKeyEvent(key({ key: " ", keyCode: 32, isComposing: true }))).toBe(true);
  guard.end();
  expect(guard.ownsKeyEvent(key({ type: "keypress", key: " " }))).toBe(true);
  expect(guard.ownsKeyEvent(key({ type: "keyup", key: " " }))).toBe(true);
  expect(guard.ownsKeyEvent(key({ key: " ", keyCode: 32 }))).toBe(false);
  advance(IME_CANDIDATE_GUARD_MS + 1);
  expect(guard.ownsKeyEvent(key({ type: "keypress", key: " " }))).toBe(false);
});

it("guards trailing plain candidate keys only after empty composition updates", () => {
  const { guard, advance } = fixture();
  guard.start();
  guard.update("为什么");
  guard.end();
  expect(guard.ownsKeyEvent(key({ key: " ", keyCode: 32 }))).toBe(false);

  guard.start();
  guard.update("wei");
  guard.update("");
  guard.end();
  expect(guard.ownsKeyEvent(key({ key: " ", keyCode: 32 }))).toBe(true);
  expect(guard.ownsKeyEvent(key({ type: "keypress", key: " " }))).toBe(true);
  expect(guard.ownsKeyEvent(key({ type: "keyup", key: " " }))).toBe(true);
  expect(guard.ownsKeyEvent(key({ key: "2", keyCode: 50 }))).toBe(true);
  expect(guard.ownsKeyEvent(key({ key: "a" }))).toBe(false);
  // A fresh non-candidate press proves ordinary typing resumed.
  expect(guard.ownsKeyEvent(key({ key: "1", keyCode: 49 }))).toBe(false);

  guard.start();
  guard.update("");
  guard.end();
  advance(IME_CANDIDATE_GUARD_MS + 1);
  expect(guard.ownsKeyEvent(key({ key: " ", keyCode: 32 }))).toBe(false);
  expect(guard.ownsKeyEvent(key({ key: " ", keyCode: 32, shiftKey: true }))).toBe(false);
});

it("ignores composing updates for non-composition input and resets on blur", () => {
  const { guard } = fixture();
  guard.start();
  guard.update("为什么");
  guard.input("insertCompositionText");
  expect(guard.ownsKeyEvent(key({ key: "a" }))).toBe(true);
  guard.input("insertText");
  expect(guard.ownsKeyEvent(key({ key: "a" }))).toBe(false);

  guard.start();
  guard.reset();
  expect(guard.ownsKeyEvent(key({ key: "a" }))).toBe(false);
});

it("expires a composition that never ended", () => {
  const { guard, advance } = fixture();
  guard.start();
  guard.update("为什么");
  advance(IME_COMPOSITION_STALE_MS + 1);
  expect(guard.ownsKeyEvent(key({ key: "a" }))).toBe(false);
});
