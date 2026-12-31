import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import postcss from "postcss";
import ts from "typescript";

export type Finding = { file: string; line: number; rule: string; message: string };
const ui = "packages/ui/src/";
const workspace = "packages/workspace/src/";
const renderer = "desktop/src/renderer/";
const hostEntries = new Set(["web/src/app/globals.css", renderer + "src/styles.css"]);
const retired = new Set((
  "background foreground primary primary-foreground muted muted-foreground secondary border ring destructive " +
  "radius font-system-sans font-system-mono fg brand-ink mut line base side nav sel paper text body label " +
  "faint shade hover select field depth subtle warn danger idle arrow"
).split(" ").map(name => "--" + name));

const literalColor = /(?<![&\w])#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)\((?!\s*(?:from\b|var\())/i;
const namedColor = /(?:^|[ (,:])(?:black|white|red|blue|green|gray|grey|orange|purple|yellow|pink)\b(?!-)/i;
const palette = /\b(?:bg|text|ring|outline|border|divide|stroke|fill|shadow|from|to|via|decoration|accent|caret|placeholder)-(?:white|black|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})\b|--color-(?:[a-z]+-\d+|black|white)\b/;
const isPaletteToken = /^--ev-(?:gray-\d+|neutral-(?:dark|light)|white|ink|vermilion|jade)$/;

const weights = new Set([400, 500, 600]);
const fontPrefix = /^(?:normal|italic|oblique|small-caps|(?:ultra-|extra-|semi-)?(?:condensed|expanded)|[+-]?[\d.]+(?:deg|rad|grad|turn|%))$/i;

// Stop at the font size. Line heights, family names and numbers inside
// functions are not weights. PostCSS keeps quoted names and var() intact.
function invalidWeight(prop: string, input: string): string | undefined {
  const shorthand = prop === "font" || prop.startsWith("--ev-type-");
  if (prop === "font-variation-settings" || prop === "fontVariationSettings") {
    for (const axis of postcss.list.comma(input)) {
      const weight = /^["']wght["']\s+(.+)$/.exec(axis)?.[1];
      if (weight) return invalidWeight("font-weight", weight);
    }
  }
  if (!shorthand && !/^(?:fontWeight(?:Bold)?|font-weight|--(?:ev-)?(?:font-)?weight-.+|--text-.+--font-weight)$/.test(prop)) return;
  const value = input.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s*!important\s*$/i, "");
  for (const part of postcss.list.space(value)) {
    if (shorthand && fontPrefix.test(part)) continue;
    if (/^var\(/i.test(part)) {
      const [name, fallback] = postcss.list.comma(part.slice(4, -1));
      if (/^--font-weight-(?:thin|extralight|light|bold|extrabold|black)$/.test(name)) return name;
      if (fallback) return invalidWeight(prop, fallback);
    }
    if (/^(?:bold|bolder|lighter)$/i.test(part)) return part;
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(part) &&
      !(shorthand && Number(part) === 0) && !weights.has(Number(part))) return part;
    if (shorthand) break;
  }
}

// Match complete utility names, including variants, !important and arbitrary
// weights. In particular, font-[family-name:...] is a font family.
const weightClass = /(?<![\w-])(?:font-(thin|extralight|light|bold|extrabold|black|\d+)|font-\[(?!family-name:)(?:number:)?([^\]]+)\]|\[(font(?:-weight|-variation-settings)?):([^\]]+)\])(?![\w-])/g;

// These are assets, not interface surfaces. A different literal in the same file still fails.
function isArtwork(file: string, value: string) {
  if (file === workspace + "brand.tsx") return value === "#C93D32";
  if (file === renderer + "src/agent/management/agent-icon.tsx") return value === "#D97757";
  return file === workspace + "_components/settings/files-preview.tsx" &&
    value.startsWith("<svg ") && value.endsWith("</svg>") &&
    !literalColor.test(value.replace(/fill="(?:#C93D32|#24211E|#FFFFFF)"/g, ""));
}

function needsNative(file: string, node: ts.JsxOpeningLikeElement) {
  const tag = node.tagName.getText();
  function literal(name: string) {
    const attr = node.attributes.properties.find(a => ts.isJsxAttribute(a) && a.name.getText() === name);
    if (attr && ts.isJsxAttribute(attr) && attr.initializer && ts.isStringLiteral(attr.initializer)) {
      return attr.initializer.text;
    }
  }
  switch (tag) {
    case "button":
      // Roving focus ticks and combobox options do not behave like ordinary action buttons.
      return (file === workspace + "chat/_components/turn-rail.tsx" && literal("data-slot") === "turn-tick") ||
        (file === renderer + "src/workbench/new-tool.tsx" && literal("role") === "option");
    case "dialog":
      return [
        ui + "dialog.tsx",
        workspace + "chat/_components/chat-view.tsx", // responsive navigation
        workspace + "chat/_components/web-inspector.tsx", // responsive inspector
        workspace + "_components/plugin-workspace/plugin-panel.tsx", // preload DOM verification
        workspace + "_components/plugin-workspace/plugin-navigation.tsx", // native window handoff
      ].includes(file);
    case "textarea": return file === ui + "textarea.tsx";
    case "select":
      return file === workspace + "_components/management.tsx" ||
        file === workspace + "_components/plugin-app-controls/form.tsx"; // isolated plugin form
    case "input": {
      const type = literal("type");
      return ["file", "checkbox", "radio", "hidden"].includes(type ?? "") ||
        (file === workspace + "_components/automation/pages.tsx" && type === "date") ||
        (file === workspace + "_components/mcp/mcp-dialog.tsx" && type === "password");
    }
    default: return true;
  }
}

export function inspect(file: string, source: string, tokens: ReadonlySet<string>): Finding[] {
  const issues: Finding[] = [];
  const report = (line: number, rule: string, message: string) => issues.push({ file, line, rule, message });
  const tokenFile = file.startsWith(ui + "tokens/") && file.endsWith(".css");

  function checkWeight(prop: string, value: string, line: number) {
    const bad = invalidWeight(prop, value);
    if (bad) report(line, "weight", `字重 ${bad} 不在规范内，请使用 400、500 或 600`);
  }

  function utilities(text: string, line: number) {
    for (const match of text.matchAll(weightClass)) {
      const [, named, arbitrary, prop, value] = match;
      if (named && !/^\d+$/.test(named)) {
        report(line, "weight", `字重 ${match[0]} 不在规范内，请使用 font-normal、font-medium 或 font-semibold`);
      } else {
        checkWeight(prop ?? "font-weight", (named ?? arbitrary ?? value).replaceAll("_", " "), line);
      }
    }
  }

  function inlineStyles(text: string, line: number) {
    for (const match of text.matchAll(/(?:^|[;{])\s*(font(?:-weight|-variation-settings)?)\s*:\s*([^;}]+)/gi)) {
      checkWeight(match[1].toLowerCase(), match[2], line);
    }
  }

  function variable(name: string, line: number) {
    if (retired.has(name)) report(line, "legacy", `旧别名 ${name}，请改用 --ev-* 语义令牌`);
    if (!tokenFile && isPaletteToken.test(name)) report(line, "primitive", `不要直接使用基础色 ${name}`);
    if (name.startsWith("--ev-") && !name.endsWith("-") && !tokens.has(name)) report(line, "unknown", `未定义的令牌 ${name}`);
  }

  function value(text: string, line: number, css: boolean) {
    const clean = text.replace(/url\([^)]*\)/g, "");
    for (const match of clean.matchAll(/(?:var|_var)\(\s*(--[\w-]+)(?=\s*[,)]|$)/g)) variable(match[1], line);
    if (tokenFile) return;
    const raw = palette.exec(clean) ?? literalColor.exec(clean) ?? (css && namedColor.exec(clean));
    if (raw) {
      report(line, "color", `颜色 ${raw[0].trim()} 应使用语义令牌或主题工具类`);
    }
  }

  function stylesheet(text: string, offset = 0) {
    const root = postcss.parse(text, { from: file });
    if (hostEntries.has(file)) {
      const imports = root.nodes.flatMap(node =>
        node.type === "atrule" && node.name === "import" ? [node.params.replace(/["']/g, "")] : []);
      if (imports.indexOf("tailwindcss") < 0 || imports.indexOf("@best/workspace/styles.css") <= imports.indexOf("tailwindcss")) {
        report(1, "entry", "请先加载 Tailwind，再加载 @best/workspace/styles.css");
      }
    }
    root.walkDecls(decl => {
      const line = (decl.source?.start?.line ?? 1) + offset;
      checkWeight(decl.prop.toLowerCase(), decl.value, line);
      if (retired.has(decl.prop) || decl.prop.startsWith("--ev-")) variable(decl.prop, line);
      if (!tokenFile && decl.prop.startsWith("--ev-") && tokens.has(decl.prop) &&
        !/^--ev-(?:icon-button-size|button-height|icon-size|button-icon|dialog-width|dialog-padding)$/.test(decl.prop)) {
        report(line, "override", `请勿在令牌层外重定义 ${decl.prop}`);
      }
      value(decl.value, line, true);
    });
    root.walkAtRules("apply", rule => {
      utilities(rule.params, (rule.source?.start?.line ?? 1) + offset);
    });
    root.walkRules(rule => {
      const seen = new Set<string>();
      rule.each(decl => {
        if (decl.type !== "decl") return;
        const key = decl.prop + ":" + decl.value + (decl.important ? "!important" : "");
        if (seen.has(key)) report((decl.source?.start?.line ?? 1) + offset, "duplicate", `重复声明 ${key}`);
        seen.add(key);
      });
    });
  }

  if (file.endsWith(".css")) stylesheet(source);
  else if (file.endsWith(".html")) {
    const html = source.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, " "));
    for (const style of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      stylesheet(style[1], html.slice(0, style.index).split("\n").length - 1);
    }
    for (const attr of html.matchAll(/(?<=\s)(class|style|font-weight)\s*=\s*(["'])(.*?)\2/gis)) {
      const line = html.slice(0, attr.index).split("\n").length;
      const name = attr[1].toLowerCase();
      if (name === "class") utilities(attr[3], line);
      else if (name === "style") inlineStyles(attr[3], line);
      else checkWeight("font-weight", attr[3], line);
    }
  } else {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const line = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    function styleValue(prop: string, expr: ts.Node) {
      if (ts.isStringLiteralLike(expr) || ts.isNumericLiteral(expr)) checkWeight(prop, expr.text, line(expr));
      else if (ts.isTemplateExpression(expr)) {
        // Only a complete prefix can be checked, e.g. `650 13px ${family}`.
        const prefix = expr.head.text.replace(/\S+$/, "");
        if (prefix) checkWeight(prop, prefix, line(expr));
      }
      else if (ts.isJsxExpression(expr) && expr.expression) styleValue(prop, expr.expression);
      else if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) styleValue(prop, expr.expression);
      else if (ts.isConditionalExpression(expr)) {
        styleValue(prop, expr.whenTrue);
        styleValue(prop, expr.whenFalse);
      }
    }
    function visit(node: ts.Node) {
      if ((ts.isPropertyAssignment(node) || ts.isJsxAttribute(node)) && node.initializer) {
        const name = ts.isStringLiteral(node.name) ? node.name.text : node.name.getText();
        if (name.startsWith("font")) styleValue(name, node.initializer);
      } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) && node.left.name.text.startsWith("font")) {
        styleValue(node.left.name.text, node.right);
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "setProperty" && node.arguments.length >= 2 && ts.isStringLiteral(node.arguments[0])) {
        styleValue(node.arguments[0].text, node.arguments[1]);
      }
      if (!file.startsWith(ui) && ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) &&
        /^@base-ui\/react\/(?:button|input|dialog|menu|popover|tooltip)\b/.test(node.moduleSpecifier.text)) {
        report(line(node), "control", "请从 @best/ui 引入共享控件");
      }
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && !needsNative(file, node)) {
        report(line(node), "control", `请复用共享控件，避免手写 <${node.tagName.getText()}>`);
      }
      if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText() === "IconButton" &&
        !node.attributes.properties.some(a => ts.isJsxAttribute(a) && /^aria-(label|labelledby)$/.test(a.name.getText()) &&
          a.initializer && (!ts.isStringLiteral(a.initializer) || a.initializer.text.trim()))) {
        report(line(node), "label", "图标按钮需要可访问名称");
      }
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        const text = node.text;
        const parent = node.parent;
        if (isArtwork(file, text)) return;
        if (text.includes("font")) {
          utilities(text, line(node));
          inlineStyles(text, line(node));
        }
        if (/^--[\w-]+$/.test(text)) variable(text, line(node));
        const prop = ts.isJsxAttribute(parent) || ts.isPropertyAssignment(parent) ? parent.name.getText() : "";
        const isStyle = /^(?:color|background(?:Color)?|borderColor|fill|stroke|outlineColor|boxShadow)$/.test(prop);
        value(text, line(node), isStyle);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  return issues;
}

export function checkDesign(root: string) {
  const files: string[] = [];
  function collect(dir: string, extensions = /\.(?:css|tsx?|jsx?|html)$/) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const file = posix.join(dir, entry.name);
      if (entry.isDirectory()) collect(file, extensions);
      else if (entry.isFile() && extensions.test(file)) files.push(file);
    }
  }
  for (const dir of [ui, workspace, "web/src", renderer]) collect(dir);
  collect("desktop/src/preload", /\.(?:css|html)$/);
  files.sort();
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const tokens = new Set<string>();
  for (const file of files.filter(path => path.startsWith(ui) && path.endsWith(".css"))) {
    postcss.parse(read(file)).walkDecls(/^--ev-/, decl => { tokens.add(decl.prop); });
  }
  const findings = files.flatMap(file => inspect(file, read(file), tokens));
  return { files: files.length, tokens: tokens.size, findings };
}
