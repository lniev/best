import { defineConfig, hasStreamingSuccessResponse, pascal, type OutputClientFunc } from "orval";
import ts from "typescript";

// Keep Orval's overloads and query keys, but scope their dependencies to one
// application (or SSR request). Neither React nor Query is a runtime import.
function bindOperations(source: string, operationNames: Set<string>) {
  const file = ts.createSourceFile("operations.ts", source, ts.ScriptTarget.Latest, true);
  const shared: string[] = [];
  const methods: string[] = [];
  const hooks: string[] = [];
  const methodNames = new Set<string>();
  const hookNames = new Set<string>();

  for (const statement of file.statements) {
    const code = statement.getFullText(file);
    const variable = ts.isVariableStatement(statement) && statement.declarationList.declarations[0];
    const name = variable && variable.initializer && ts.isArrowFunction(variable.initializer)
      ? variable.name.getText(file)
      : ts.isFunctionDeclaration(statement) && statement.name?.text;
    const exported = ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.find(m => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!name || !exported) {
      shared.push(code);
      continue;
    }
    const hook = /^use[A-Z]/.test(name) && !operationNames.has(name);
    (hook ? hookNames : methodNames).add(name);
    (hook ? hooks : methods).push(file.text.slice(statement.pos, exported.getStart(file)) +
      file.text.slice(exported.end, statement.end));
  }
  const runtime = ["useQuery", "useMutation"].filter(name => hooks.some(code => code.includes(name + "(")));
  const runtimeKeys = runtime.map(name => JSON.stringify(name)).join(" | ") || "never";
  const result = `
    ${shared.join("\n")}
    type QueryRuntime = Pick<typeof import("@tanstack/react-query"), ${runtimeKeys}>;
    export function createGeneratedApi({ apiFetch }: Pick<import("../index.js").ApiClient, "apiFetch">) {
      ${methods.join("\n")}
      function bindHooks({ ${runtime.join(", ")} }: QueryRuntime) {
        ${hooks.join("\n")}
        return { ${[...hookNames].join(", ")} };
      }
      return { ${[...methodNames, "bindHooks"].join(", ")} };
    }
  `;
  return ts.createPrinter().printFile(ts.createSourceFile("api.ts", result, ts.ScriptTarget.Latest));
}

const validatedQuery: OutputClientFunc = (clients) => {
  const query = clients["react-query"];
  return {
    ...query,
    dependencies: (...args) => [
      ...(query.dependencies?.(...args) ?? []).map(dep => ({
        ...dep,
        exports: dep.exports.filter(item => !item.values),
      })),
      ...(clients.zod.dependencies?.(...args) ?? []),
    ],
    header(params) {
      const header = query.header?.(params) ?? "";
      const result = typeof header === "string" ? { implementation: header } : header;
      return {
        ...result,
        implementation: result.implementation + (params.clientImplementation.includes("ResponseData<") ? `
type SuccessBody = Omit<import('@best/contracts').SuccessResponse<unknown>, 'code'> & { code: number };
type ResponseData<T> = T extends SuccessBody ? T['data'] : T;
` : ""),
        transformClientImplementation: source => bindOperations(
          source, new Set(Object.values(params.verbOptions).map(verb => verb.operationName)),
        ),
      };
    },
    async client(verb, options, _, output) {
      // Streaming bodies belong to the caller of client.raw(), never a Query cache.
      if (hasStreamingSuccessResponse(verb.response)) {
        return { implementation: "", imports: [], docComment: "" };
      }
      const { definition, types } = verb.response;
      const json = types.success.some(({ contentType }) => /[/+]json$/i.test(contentType));
      const success = json ? `ResponseData<${definition.success}>` : definition.success;
      const api = await query.client({
        ...verb,
        // This mutator is a factory parameter, so no module import is needed.
        mutator: {
          name: "apiFetch", path: "", default: false, hasSecondArg: true,
          hasThirdArg: false, hasErrorType: false, errorTypeName: "", isHook: false,
        },
        response: { ...verb.response, definition: { success, errors: "unknown" } },
      }, options, "react-query", output);

      // The wire schema must include the full envelope. Validate original
      // inputs here too, before Orval serializes path, query and body.
      const typeName = pascal(verb.typeName) + "Schema";
      const schemas = await clients.zod.client({ ...verb, typeName }, options, "zod", output);
      const checks: string[] = [];
      if (verb.params.length) {
        const names = verb.params.map(param => param.name).join(", ");
        checks.push(`${typeName}Params.parse({ ${names} });`);
      }
      for (const prop of verb.props) {
        if (prop.type === "body" || prop.type === "queryParam") {
          const suffix = prop.type === "body" ? "Body" : "QueryParams";
          checks.push(`${typeName}${suffix}${prop.required ? "" : ".optional()"}.parse(${prop.name});`);
        }
      }
      const responses = new Set<string>();
      for (const { key, contentType, value } of types.success) {
        const name = pascal(`${typeName}-${key}-response`);
        // Orval emits unknown for text/html despite the explicit string schema.
        if (contentType?.startsWith("text/") && value === "string") {
          schemas.implementation = schemas.implementation.replace(
            `const ${name} = zod.unknown()`, `const ${name} = zod.string()`,
          );
        }
        // OpenAPI cannot carry the cross-field, privacy and ordering checks,
        // or the read-only fallback for future activity kinds.
        if (verb.operationId === "listMessages" && key === "200") {
          schemas.implementation += '\nimport { readMessageListSchema, successResponseSchema } from "@best/contracts";\n';
          responses.add('"200": successResponseSchema(readMessageListSchema)');
        } else {
          responses.add(`"${key}": ${name}`);
        }
      }
      const format = verb.response.isBlob ? '"blob"' : json ? '"json"' : "undefined";
      checks.push(`options = { ...options, responseType: ${format}, responseSchemas: { ${[...responses].join(", ")} } };`);

      const call = "return apiFetch<";
      if (!api.implementation.includes(call)) throw new Error(`Missing Fetch call for ${verb.operationId}`);
      // Keep exported aliases independent of the closure and preserve null.
      const result = `Awaited<ReturnType<typeof ${verb.operationName}>>`;
      api.implementation = schemas.implementation + api.implementation
        .replaceAll(`NonNullable<${result}>`, success)
        .replaceAll(result, success)
        .replaceAll("{ signal, ...requestOptions }",
          "{ ...requestOptions, signal: requestOptions?.signal ? AbortSignal.any([signal, requestOptions.signal]) : signal }")
        .replace(call, checks.join("\n") + "\n" + call);
      return api;
    },
  };
};

export default defineConfig({
  best: {
    input: {
      target: "../../server/openapi.json",
      // Session operations must go through the application's auth-client.
      filters: { mode: "exclude", tags: ["auth"], operationIds: ["login", "refresh", "logout"] },
      override: {
        transformer: spec => ({
          ...spec,
          paths: Object.fromEntries(Object.entries(spec.paths ?? {}).filter(
            ([path]) => !/^\/api\/auth(?:\/|$)/i.test(path),
          )),
        }),
      },
    },
    output: {
      target: "src/generated/index.ts",
      mode: "single",
      client: validatedQuery,
      httpClient: "fetch",
      override: {
        query: { version: 5 },
        fetch: { includeHttpResponseReturnType: false },
        zod: { version: 4, generateEachHttpStatus: true },
      },
    },
  },
});
