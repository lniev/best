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
      if (retired.has(decl.prop) || decl.prop.startsWith("--ev-")) variable(decl.prop, line);
      if (!tokenFile && decl.prop.startsWith("--ev-") && tokens.has(decl.prop) &&
        !/^--ev-(?:icon-button-size|button-height|icon-size|button-icon|dialog-width|dialog-padding)$/.test(decl.prop)) {
        report(line, "override", `请勿在令牌层外重定义 ${decl.prop}`);
      }
      value(decl.value, line, true);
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
    for (const style of source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      stylesheet(style[1], source.slice(0, style.index).split("\n").length - 1);
    }
  } else {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const line = (node: ts.Node) => tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    function visit(node: ts.Node) {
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
  function collect(dir: string) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const file = posix.join(dir, entry.name);
      if (entry.isDirectory()) collect(file);
      else if (entry.isFile() && /\.(?:css|tsx?|jsx?|html)$/.test(file)) files.push(file);
    }
  }
  for (const dir of [ui, workspace, "web/src", renderer]) collect(dir);
  files.sort();
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const tokens = new Set<string>();
  for (const file of files.filter(path => path.startsWith(ui) && path.endsWith(".css"))) {
    postcss.parse(read(file)).walkDecls(/^--ev-/, decl => { tokens.add(decl.prop); });
  }
  const findings = files.flatMap(file => inspect(file, read(file), tokens));
  return { files: files.length, tokens: tokens.size, findings };
}
