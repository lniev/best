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

test("font declarations and typography tokens use only the three interface weights", () => {
  for (const weight of ["100", "300", "450", "520", "550", "620", "650", "660", "700", "900", "bold", "bolder", "lighter"]) {
    assert.deepEqual(rules(`.title { font-weight: ${weight} !important }`), ["weight"]);
    assert.deepEqual(rules(`.title { font: italic ${weight} 13px/20px system-ui }`), ["weight"]);
  }
  const file = "packages/ui/src/tokens/typography.css";
  const source = [
    ":root {",
    "  --ev-type-good: 500 13px/20px sans-serif;",
    "  --ev-type-bad: 550 14px/22px system-ui;",
    "  --ev-type-body: var(--ev-type-good, 700 15px/25px sans-serif);",
    "}",
  ].join("\n");
  const known = new Set(["--ev-type-good", "--ev-type-bad", "--ev-type-body"]);
  assert.deepEqual(inspect(file, source, known).map(({ line, rule }) => [line, rule]), [[3, "weight"], [4, "weight"]]);
  assert.deepEqual(rules('.a { font-variation-settings: "opsz" 14, "wght" 720; }'), ["weight"]);
  assert.deepEqual(rules('.a { font-weight: var(--weight, var(--fallback, 575)) }'), ["weight"]);
  assert.deepEqual(rules('.a { font-weight: var(--font-weight-bold) }'), ["weight"]);
  assert.deepEqual(rules('.a { font-weight: var(--font-weight-semibold) }'), []);
  assert.deepEqual(rules('@theme { --font-weight-title: 650; --text-label--font-weight: 550; }'), ["weight", "weight"]);
});

test("font rules leave inheritance, family names, sizes and line heights alone", () => {
  for (const weight of ["400", "500", "600", "normal", "inherit", "unset", "var(--weight, 400)"]) {
    assert.deepEqual(rules(`.title { font-weight: ${weight} }`), []);
  }
  for (const font of [
    '400 13px/20px system-ui', 'italic 600 1rem / 700 "Inter 550"', '0.94em/1.55 var(--mono, monospace)',
    '14px / 800 "Bold"', 'normal 0/0 "Roboto 900"', 'var(--caption, 500 13px/20px sans-serif)',
  ]) assert.deepEqual(rules(`.title { font: ${font} }`), []);
  assert.deepEqual(rules('/* font-weight: 700 */ .a { font-family: "Bold"; line-height: 900 }'), []);
  assert.deepEqual(rules('const style = { font: `16${unit} system-ui`, fontWeight: `5${suffix}` }', "theme.ts"), []);
});

test("static typed styles, SVG attributes and embedded CSS are checked at their source lines", () => {
  const source = [
    "const style = { fontSize: 700, lineHeight: 800, fontFamily: 'Inter 900' };",
    'const pane = <div style={{ fontWeight: active ? 500 : 550 }} />;',
    'const icon = <text fontWeight={700}>700</text>;',
    'const label = { "font-weight": "bold" };',
    'const font = { font: "italic 650 1rem/1.5 system-ui" };',
    'const css = ".item {font-weight: 520;}";',
    'el.style.fontWeight = "900";',
    'const ok = <span style={{fontWeight: 500, font: "400 13px/20px sans-serif"}}/>;',
    'const terminal = { fontWeight: 400, fontWeightBold: 700 };',
    'const labelStyle = { font: `650 16px ${family}` };',
    'el.style.setProperty("font-weight", "bold");',
  ].join("\n");
  const found = inspect("view.tsx", source, tokens);
  assert.deepEqual(found.map(issue => issue.line), [2, 3, 4, 5, 6, 7, 9, 10, 11]);
  assert.ok(found.every(issue => issue.rule === "weight"));
  assert.deepEqual(rules('<style>p{font: bold 14px Arial}</style><span style="font-weight:550">x</span>', "window.html"),
    ["weight", "weight"]);
});

test("Tailwind weight utilities include variants and arbitrary values without flagging font families", () => {
  for (const name of [
    "font-thin", "hover:font-extralight", "dark:font-light", "sm:!font-bold", "font-extrabold!",
    "font-black", "font-[550]", "font-[number:620]", "[font-weight:650]", "[font:700_13px/20px_sans-serif]",
  ]) assert.deepEqual(rules(`const title = <div className="mt-2 ${name}" />`, "page.tsx"), ["weight"], name);
  assert.deepEqual(rules('.title { @apply font-bold }'), ["weight"]);
  assert.deepEqual(rules('<div class="font-bold">700</div>', "window.html"), ["weight"]);
  assert.deepEqual(rules('<!-- <span style="font-weight: bold"> -->', "window.html"), []);
  assert.deepEqual(rules('const classes = `font-bold ${text} hover:font-[650]`;', "page.tsx"), ["weight", "weight"]);
  assert.deepEqual(rules('const classes = "font-sans font-medium font-normal font-semibold font-[400] font-[family-name:Inter_700]";', "page.tsx"), []);
});
