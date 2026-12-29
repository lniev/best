import {
  ApiError,
  HttpError,
  type ApiFetch,
  type FetchOptions,
} from "@best/api-client";
import {
  DescribePluginAppReadSchema200Response,
  PreparePluginAppReadSchema200Response,
  DecidePluginAppReadSchema200Response,
  ListMcpApprovalsV2Schema200Response,
  DecideMcpApprovalV2Schema200Response,
  BindPluginReadToolSchema200Response,
  ListPluginReadOptionsSchema200Response,
  UnbindPluginReadToolSchema200Response,
  CreatePluginSchema200Response,
  GetPluginOperationSchema200Response,
  InstallPluginPackageSchema200Response,
  InstallPluginPackageV2Schema200Response,
  ListPluginCatalogSchema200Response,
  ListPluginCatalogV2Schema200Response,
  ListPluginsSchema200Response,
  ReadPluginResourcesSchema200Response,
  RemovePluginSchema200Response,
  ReplacePluginCatalogPinsSchema200Response,
  ReplacePluginPinsSchema200Response,
  ReplacePluginSchema200Response,
  ResolvePluginSchema200Response,
  SetPluginEnabledSchema200Response,
  UpgradePluginPackageSchema200Response,
  UpgradePluginPackageV2Schema200Response,
} from "@best/api-client/generated";
import type { AuthClient } from "@best/auth-client";
import {
  errorResponseSchema,
  pluginParamsSchema,
  pluginAppInputSchema,
  pluginAppApprovalSchema,
  pluginAppResultSchema,
  mcpApprovalListV2Schema,
  pluginCatalogSnapshotSchema,
  pluginCatalogSnapshotV2Schema,
  pluginListSchema,
  pluginReadLinkSchema,
  pluginReadOptionsSchema,
  pluginReceiptSchema,
  pluginResourcesSchema,
  pluginTargetSchema,
  successResponseSchema,
  type PluginCatalogSnapshot,
  type PluginManifest,
  type PluginPackageFeature,
} from "@best/contracts";
import { z, type ZodType } from "zod";

// Historic non-SDK summaries can describe unsupported features as strings.
// Only display values understood by this workspace, never infer a grant.
const features = new Set<string>([
  "host",
  "chat",
  "sdk",
  "service",
  "deployed",
  "declarative",
  "files",
  "skills",
  "tools",
  "mcp",
  "permissions",
] satisfies PluginPackageFeature[]);
const actions = new Set<string>([
  "host.call",
  "pages.open",
  "views.open",
  "services.start",
  "files.selectRead",
  "services.call",
  "tasks.observe",
  "tasks.cancel",
  "tasks.readResult",
] satisfies NonNullable<PluginManifest["permissions"]>[number]["action"][]);

function knownCapabilities({ list }: PluginCatalogSnapshot) {
  return list.every(
    (item) =>
      !("source" in item) ||
      (item.unsupported.every((key) => features.has(key)) &&
        item.requestedPermissions.every(({ action }) => actions.has(action))),
  );
}

// Use the generated operation's validator as the key. Orval sets it *after*
// spreading caller options. Its object parsers can discard unknown wire keys.
const responses = new Map<ZodType, ZodType<{ userId: number }>>([
  [
    ListPluginCatalogSchema200Response,
    pluginCatalogSnapshotSchema.refine(knownCapabilities),
  ],
  [
    ListPluginCatalogV2Schema200Response,
    pluginCatalogSnapshotV2Schema.refine(knownCapabilities),
  ],
  [ListPluginsSchema200Response, pluginListSchema],
  [ReadPluginResourcesSchema200Response, pluginResourcesSchema],
  [ResolvePluginSchema200Response, pluginTargetSchema],
  [CreatePluginSchema200Response, pluginReceiptSchema],
  [GetPluginOperationSchema200Response, pluginReceiptSchema],
  [InstallPluginPackageSchema200Response, pluginReceiptSchema],
  [InstallPluginPackageV2Schema200Response, pluginReceiptSchema],
  [RemovePluginSchema200Response, pluginReceiptSchema],
  [ReplacePluginCatalogPinsSchema200Response, pluginReceiptSchema],
  [ReplacePluginPinsSchema200Response, pluginReceiptSchema],
  [ReplacePluginSchema200Response, pluginReceiptSchema],
  [SetPluginEnabledSchema200Response, pluginReceiptSchema],
  [UpgradePluginPackageSchema200Response, pluginReceiptSchema],
  [UpgradePluginPackageV2Schema200Response, pluginReceiptSchema],
]);

// The new routes do not echo the user ID. Require the generated operation,
// HTTP method and canonical URL to agree before accepting their wire shape.
const reads = new Map<ZodType, [string, ZodType]>([
  [
    ListPluginReadOptionsSchema200Response,
    ["options", pluginReadOptionsSchema],
  ],
  [BindPluginReadToolSchema200Response, ["bind", pluginReadLinkSchema]],
  [UnbindPluginReadToolSchema200Response, ["unbind", z.null()]],
  [DescribePluginAppReadSchema200Response, ["app/input", pluginAppInputSchema]],
  [
    PreparePluginAppReadSchema200Response,
    ["app/prepare", pluginAppApprovalSchema],
  ],
  [
    DecidePluginAppReadSchema200Response,
    ["app/decide", pluginAppResultSchema.nullable()],
  ],
  [ListMcpApprovalsV2Schema200Response, ["approvals", mcpApprovalListV2Schema]],
  [DecideMcpApprovalV2Schema200Response, ["approvals/decision", z.null()]],
]);

function readResponse(path: string, options?: FetchOptions) {
  const generated = options?.responseSchemas?.[200];
  const operation = generated && reads.get(generated);
  const app = /^\/api\/agent\/plugins\/v2\/([^/]+)\/read\/(.+)$/.exec(path);
  const approvals = "/api/agent/mcp/v2/";
  if (!operation && !app && !path.startsWith(approvals)) return;
  const invalid = () => new ApiError("validation", "工具请求路径无效");
  if (!operation || options?.params || options?.auth === false) throw invalid();
  const [route, schema] = operation;
  if (options?.method !== (route === "approvals" ? "GET" : "POST"))
    throw invalid();
  if (route.startsWith("approvals")) {
    if (path !== approvals + route) throw invalid();
    return schema;
  }
  if (
    !app ||
    app[2] !== route ||
    !pluginParamsSchema.safeParse({ installationId: app[1] }).success
  )
    throw invalid();
  const id = app[1];
  if (route === "options")
    return pluginReadOptionsSchema.refine(
      (data) => data.at.installationId === id,
    );
  if (route === "app/input")
    return pluginAppInputSchema.refine((data) => data.at.installationId === id);
  if (route === "app/prepare")
    return pluginAppApprovalSchema.refine(
      (data) => data.source.installationId === id,
    );
  return schema;
}

const failure = errorResponseSchema.strict();

function safeError(error: unknown) {
  if (
    !(error instanceof ApiError) ||
    (error.kind !== "http" && error.kind !== "business")
  )
    return error;
  // Preserve status and correlation without retaining text, fields or body.
  const data = {
    code: failure.safeParse(error.data).data?.code,
    requestId: error.requestId,
  };
  const response = error.status
    ? new Response(null, { status: error.status })
    : undefined;
  return error.kind === "http" && response
    ? new HttpError(response, data)
    : new ApiError(error.kind, "应用请求失败", response, data);
}

export function withPluginResponses(
  apiFetch: ApiFetch,
  auth: AuthClient,
): ApiFetch {
  return async <T>(path: string, options?: FetchOptions) => {
    const generated = options?.responseSchemas?.[200];
    const owned = generated && responses.get(generated);
    const schema = readResponse(path, options) ?? owned;
    if (!generated || !schema) return apiFetch<T>(path, options);
    const session = auth.getSnapshot();
    if (!session.user) throw new ApiError("abort", "应用登录已失效");
    const expected = session.user.id;
    const data = owned?.refine((value) => value.userId === expected) ?? schema;
    const validate = successResponseSchema(data)
      .strict()
      .refine((value) => generated.safeParse(value).success);
    const current = () => {
      if (auth.getSnapshot() !== session)
        throw new ApiError("abort", "应用登录已变更");
    };
    try {
      const result = await apiFetch<T>(path, {
        ...options,
        replay: false,
        cache: "no-store",
        // Let the shared parser require a JSON media type.
        responseType: undefined,
        responseSchemas: { 200: validate },
      });
      current();
      return result;
    } catch (error) {
      current();
      throw safeError(error);
    }
  };
}
