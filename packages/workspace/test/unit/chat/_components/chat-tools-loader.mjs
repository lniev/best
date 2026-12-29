import { readFile } from "node:fs/promises";
import ts from "typescript";

const root = new URL("../../../../src/chat/_components/", import.meta.url);
const components = new Set(
  [
    "chat-tool-options",
    "chat-tool-picker",
    "chat-confirmation",
    "../../../../ui/src/button",
  ].map((name) => new URL(name + ".tsx", root).href),
);
const styles = new Set(
  ["chat", "chat-tools"].map(
    (name) => new URL(name + ".module.css", root).href,
  ),
);
export async function resolve(specifier, context, nextResolve) {
  if (
    components.has(context.parentURL) &&
    specifier === "./chat-tool-options"
  ) {
    return {
      url: new URL("chat-tool-options.tsx", root).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
export async function load(url, context, nextLoad) {
  if (styles.has(url))
    return {
      format: "module",
      shortCircuit: true,
      source: "export default {}",
    };
  if (!components.has(url)) return nextLoad(url, context);
  const { outputText } = ts.transpileModule(
    await readFile(new URL(url), "utf8"),
    {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  return { format: "module", shortCircuit: true, source: outputText };
}
