import { readFile } from "node:fs/promises";
import ts from "typescript";

// Node's built-in type stripping does not handle TSX or CSS modules.
// Only transform the two directories and their dialog dependencies.
const directory = new URL(
  "../../../../src/_components/skills/",
  import.meta.url,
);

const components = new Set(
  [
    "../../session",
    "../management",
    "../feedback",
    "catalog",
    "local-skill-directory",
    "skill-directory",
    "skill-confirmation",
    "../plugins/plugin-directory",
    "../plugins/plugin-dialog",
    "../plugins/plugin-icon",
    "../plugins/package-dialog",
    "../plugins/package-preview",
  ].map((name) => new URL(name + ".tsx", directory).href),
);
const styles = new Set(
  [
    "../management",
    "../feedback",
    "catalog",
    "local-skill-directory",
    "skill-directory",
    "skills",
    "../plugins/plugins",
  ].map((name) => new URL(name + ".module.css", directory).href),
);

export async function resolve(specifier, context, nextResolve) {
  if (components.has(context.parentURL) && specifier.startsWith(".")) {
    const url = new URL(specifier + ".tsx", context.parentURL).href;
    if (components.has(url)) return { url, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (styles.has(url)) {
    return {
      format: "module",
      shortCircuit: true,
      source: "export default {}",
    };
  }
  if (!components.has(url)) {
    return nextLoad(url, context);
  }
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
