import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

const ui = new URL("../../ui/src/", import.meta.url);
export function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith(".") && context.parentURL?.startsWith(ui.href)) {
    const file = new URL(specifier + ".tsx", context.parentURL);
    if (existsSync(file)) return { url: file.href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (!url.startsWith(ui.href) || !url.endsWith(".tsx")) return nextLoad(url, context);
  const { default: ts } = await import("typescript");
  const { outputText } = ts.transpileModule(await readFile(new URL(url), "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  });
  return { format: "module", shortCircuit: true, source: outputText };
}
