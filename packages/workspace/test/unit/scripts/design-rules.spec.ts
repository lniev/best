import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "../../../scripts/design-rules.ts";

const tokens = new Set(["--ev-text-body", "--ev-white", "--ev-border-input"]);
const rules = (source: string, file = "test.css") => inspect(file, source, tokens).map(issue => issue.rule);

test("design audit checks both host entrypoints and ignores commented imports", () => {
  for (const host of ["web/src/app/globals.css", "desktop/src/renderer/src/styles.css"]) {
    const base = '@import "tailwindcss";';
    const shared = '@import "@best/workspace/styles.css";';
    assert.deepEqual(rules(base + shared, host), []);
    assert.deepEqual(rules(shared + base, host), ["entry"]);
    assert.deepEqual(rules(base + "/* " + shared + " */", host), ["entry"]);
  }
});

test("token audit follows fallbacks and catches duplicated declarations in the same rule", () => {
  assert.deepEqual(rules(".a { color: var(--ev-text-body, var(--text)); --mut: inherit; }"), ["legacy", "legacy"]);
  assert.deepEqual(rules(".a { color: var(--ev-white); border-color: var(--ev-bordre-input) }"), ["primitive", "unknown"]);
  assert.deepEqual(rules(".a { --ev-text-body: currentColor; display: flex; display: flex }"), ["override", "duplicate"]);
  assert.deepEqual(rules(".a { display: block; display: flex } .b { display: flex }"), []);
  assert.deepEqual(rules("/* .a { color: #000 } */ .b { fill: url(#abc); color: var(--ev-text-body) }"), []);
});

test("colors are checked in CSS, markup and TSX including host utilities and dynamic classes", () => {
  for (const value of ["#aaa", "#100F", "#11223355", "white", "hsl(14 70% 40%)", "oklch(0.4 0 0)", "rgb(0,0,0)"]) {
    assert.deepEqual(rules(".card { box-shadow: 0 2px 4px " + value + "; }"), ["color"]);
  }
  assert.deepEqual(rules("<style>body { background: black }</style>", "window.html"), ["color"]);
  const jsx = [
    "// const color = '#000'",
    'const icon = <svg fill="#bce"/>;',
    'const css = {color: "red", backgroundColor: "var(--ev-text-body)"};',
    'const status = active ? "hover:bg-rose-600" : "text-foreground";',
  ].join("\n");
  assert.deepEqual(inspect("view.tsx", jsx, tokens).map(issue => issue.line), [2, 3, 4]);
  assert.deepEqual(rules('const ramp = "rgb(from " + tone + " r g b / 0)"', "canvas.ts"), []);
  assert.deepEqual(rules('const src = <svg fill="#C93D32"/>', "packages/workspace/src/brand.tsx"), []);
  assert.deepEqual(rules('const src = <svg fill="#F00"/>', "packages/workspace/src/brand.tsx"), ["color"]);
});

test("shared controls remain required alongside native inputs and specialist keyboard controls", () => {
  const path = "packages/workspace/src/chat/_components/turn-rail.tsx";
  assert.deepEqual(rules('<><button data-slot="turn-tick"/><input type="file"/><Button/><IconButton aria-label="清空"/></>', path), []);
  assert.deepEqual(rules('<><button/><input/><dialog/><textarea/><select/></>', path), Array(5).fill("control"));
  assert.deepEqual(rules('import { Menu } from "@base-ui/react/menu"; const item = <IconButton aria-label=" "/>', "menu.tsx"),
    ["control", "label"]);
});
