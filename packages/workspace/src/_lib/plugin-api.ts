import { ApiError, type FetchOptions } from "@best/api-client";
import { ZodError } from "zod";
import {
  ErrorCode,
  bindPluginReadToolSchema,
  pluginReadOptionsSchema,
  pluginReadLinkSchema,
  pluginReadTargetSchema,
  unbindPluginReadToolSchema,
  type BindPluginReadTool,
  type PluginReadLink,
  type PluginReadOptions,
  type PluginReadTarget,
  type UnbindPluginReadTool,
  createPluginSchema,
  installPluginPackageSchema,
  installPluginPackageV2Schema,
  upgradePluginPackageSchema,
  upgradePluginPackageV2Schema,
  pluginCatalogSnapshotSchema,
  pluginCatalogSnapshotV2Schema,
  readPluginResourcesSchema,
  pluginResourcesSchema,
  type InstallPluginPackage,
  type InstallPluginPackageV2,
  type PluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
  type PluginResources,
  type ReadPluginResources,
  type UpgradePluginPackage,
  type UpgradePluginPackageV2,
  pluginListSchema,
  pluginOperationParamsSchema,
  pluginParamsSchema,
  pluginReceiptSchema,
  pluginTargetSchema,
  removePluginSchema,
  replacePluginPinsSchema,
  replacePluginSchema,
  resolvePluginSchema,
  setPluginEnabledSchema,
  type CreatePlugin,
  type PluginList,
  type PluginReceipt,
  type PluginTarget,
  type RemovePlugin,
  type ReplacePlugin,
  type ReplacePluginPins,
  type ResolvePlugin,
  type SetPluginEnabled,
} from "@best/contracts";
import type { createWorkspaceApi } from "../api";

export type PluginApi = {
  listPluginReadOptions(
    id: string,
    body: PluginReadTarget,
    signal: AbortSignal,
  ): Promise<PluginReadOptions>;
  bindPluginReadTool(
    id: string,
    body: BindPluginReadTool,
    signal: AbortSignal,
  ): Promise<PluginReadLink>;
  unbindPluginReadTool(
    id: string,
    body: UnbindPluginReadTool,
    signal: AbortSignal,
  ): Promise<null>;
  listPluginCatalog(signal: AbortSignal): Promise<PluginCatalogSnapshot>;
  // Management only. Opening a view or authorizing a task still requires V1.
  listPluginCatalogV2(signal: AbortSignal): Promise<PluginCatalogSnapshotV2>;
  installPluginPackageV2(
    body: InstallPluginPackageV2,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  upgradePluginPackageV2(
    id: string,
    body: UpgradePluginPackageV2,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  replacePluginCatalogPins(
    body: ReplacePluginPins,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  installPluginPackage(
    body: InstallPluginPackage,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  upgradePluginPackage(
    id: string,
    body: UpgradePluginPackage,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  readPluginResources(
    id: string,
    body: ReadPluginResources,
    signal: AbortSignal,
  ): Promise<PluginResources>;
  listPlugins(signal: AbortSignal): Promise<PluginList>;
  createPlugin(body: CreatePlugin, signal: AbortSignal): Promise<PluginReceipt>;
  replacePluginPins(
    body: ReplacePluginPins,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  replacePlugin(
    id: string,
    body: ReplacePlugin,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  setPluginEnabled(
    id: string,
    body: SetPluginEnabled,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  removePlugin(
    id: string,
    body: RemovePlugin,
    signal: AbortSignal,
  ): Promise<PluginReceipt>;
  resolvePlugin(
    id: string,
    body: ResolvePlugin,
    signal: AbortSignal,
  ): Promise<PluginTarget>;
  getPluginOperation(id: string, signal: AbortSignal): Promise<PluginReceipt>;
};

export function pluginUpgradeConflict(error: unknown) {
  if (
    !(error instanceof ApiError) ||
    error.kind !== "http" ||
    error.status !== 409
  )
    return;
  if (error.code === ErrorCode.PLUGIN_TASK_BUSY) return "busy";
  if (error.code === ErrorCode.CONFLICT) return "conflict";
}

function path(id: string) {
  return pluginParamsSchema.parse({ installationId: id }).installationId;
}

function receipt(data: unknown, operationId: string, expected?: string | null) {
  const result = pluginReceiptSchema.parse(data);
  if (
    result.operationId !== operationId ||
    (expected !== undefined && result.installationId !== expected)
  )
    throw new ApiError("validation", "应用操作回执不匹配");
  return result;
}

function installation(data: unknown, operationId: string) {
  const result = receipt(data, operationId);
  if (!result.installationId)
    throw new ApiError("validation", "安装回执缺少安装标识");
  return result;
}

// The workspace owns login identity, operation recovery and catalog freshness.
// Keep URLs and receipts out of query keys and mutation history.
export function createPluginApi(
  api: ReturnType<typeof createWorkspaceApi>["api"],
  login: AbortSignal,
): PluginApi {
  const session = api.getSnapshot();
  function current(signal: AbortSignal) {
    if (signal.aborted) throw new ApiError("abort", "请求已取消");
    if (!session.user || api.getSnapshot() !== session)
      throw new ApiError("abort", "应用登录已变更");
  }
  async function run<T>(
    cancel: AbortSignal,
    request: (options: FetchOptions) => Promise<T>,
  ) {
    const signal = AbortSignal.any([login, cancel]);
    current(signal);
    try {
      const result = await request({
        baseUrl: window.location.origin,
        signal,
        replay: false,
        cache: "no-store",
      });
      current(signal);
      return result;
    } catch (error) {
      current(signal);
      if (error instanceof ZodError)
        throw new ApiError("validation", "应用请求格式无效");
      throw error;
    }
  }

  return {
    listPluginReadOptions: (id, body, signal) =>
      run(signal, async (options) => {
        const input = pluginReadTargetSchema.parse(body);
        const result = pluginReadOptionsSchema.parse(
          await api.listPluginReadOptions(path(id), input, {
            ...options,
            timeoutMs: 10000,
          }),
        );
        if (
          result.at.installationId !== id ||
          result.at.expectedVersion !== input.expectedVersion ||
          result.at.expectedRevisionId !== input.expectedRevisionId
        )
          throw new ApiError("validation", "插件工具来源已变化");
        return result;
      }),
    bindPluginReadTool: (id, body, signal) =>
      run(signal, async (options) => {
        const input = bindPluginReadToolSchema.parse(body);
        const link = pluginReadLinkSchema.parse(
          await api.bindPluginReadTool(path(id), input, {
            ...options,
            timeoutMs: 10000,
          }),
        );
        if (
          link.ref !== input.pick.ref ||
          link.toolId !== input.pick.toolId ||
          link.revision !== input.pick.expectedRevision
        )
          throw new ApiError("validation", "工具绑定与选择不符");
        return link;
      }),
    unbindPluginReadTool: (id, body, signal) =>
      run(signal, async (options) => {
        const input = unbindPluginReadToolSchema.parse(body);
        const result = await api.unbindPluginReadTool(path(id), input, {
          ...options,
          timeoutMs: 10000,
        });
        if (result !== null) throw new ApiError("validation", "解绑响应无效");
        return result;
      }),
    listPluginCatalog: (signal) =>
      run(signal, async (options) =>
        pluginCatalogSnapshotSchema.parse(
          await api.listPluginCatalog({ ...options, timeoutMs: 10000 }),
        ),
      ),
    listPluginCatalogV2: (signal) =>
      run(signal, async (options) =>
        pluginCatalogSnapshotV2Schema.parse(
          await api.listPluginCatalogV2({ ...options, timeoutMs: 10000 }),
        ),
      ),
    installPluginPackageV2: (body, signal) =>
      run(signal, async (options) => {
        const input = installPluginPackageV2Schema.parse(body);
        return installation(
          await api.installPluginPackageV2(input, {
            ...options,
            timeoutMs: 45000,
          }),
          input.operationId,
        );
      }),
    upgradePluginPackageV2: (id, body, signal) =>
      run(signal, async (options) => {
        const input = upgradePluginPackageV2Schema.parse(body);
        return receipt(
          await api.upgradePluginPackageV2(path(id), input, {
            ...options,
            timeoutMs: 45000,
          }),
          input.operationId,
          id,
        );
      }),
    replacePluginCatalogPins: (body, signal) =>
      run(signal, async (options) => {
        const input = replacePluginPinsSchema.parse(body);
        return receipt(
          await api.replacePluginCatalogPins(input, options),
          input.operationId,
          null,
        );
      }),
    installPluginPackage: (body, signal) =>
      run(signal, async (options) => {
        const input = installPluginPackageSchema.parse(body);
        return installation(
          await api.installPluginPackage(input, {
            ...options,
            timeoutMs: 45000,
          }),
          input.operationId,
        );
      }),
    upgradePluginPackage: (id, body, signal) =>
      run(signal, async (options) => {
        const input = upgradePluginPackageSchema.parse(body);
        return receipt(
          await api.upgradePluginPackage(path(id), input, {
            ...options,
            timeoutMs: 45000,
          }),
          input.operationId,
          id,
        );
      }),
    readPluginResources: (id, body, signal) =>
      run(signal, async (options) => {
        const input = readPluginResourcesSchema.parse(body);
        const result = pluginResourcesSchema.parse(
          await api.readPluginResources(path(id), input, {
            ...options,
            timeoutMs: 5000,
          }),
        );
        if (
          result.installationId !== id ||
          result.version !== input.expectedVersion ||
          result.revisionId !== input.revisionId ||
          result.viewId !== input.viewId
        )
          throw new ApiError("validation", "静态包与本次打开请求不匹配");
        return result;
      }),
    listPlugins: (signal) =>
      run(signal, async (options) =>
        pluginListSchema.parse(await api.listPlugins(options)),
      ),
    createPlugin: (body, signal) =>
      run(signal, async (options) => {
        const input = createPluginSchema.parse(body);
        const result = receipt(
          await api.createPlugin(input, options),
          input.operationId,
        );
        if (!result.installationId)
          throw new ApiError("validation", "添加应用回执缺少安装标识");
        return result;
      }),
    replacePluginPins: (body, signal) =>
      run(signal, async (options) => {
        const input = replacePluginPinsSchema.parse(body);
        return receipt(
          await api.replacePluginPins(input, options),
          input.operationId,
          null,
        );
      }),
    replacePlugin: (id, body, signal) =>
      run(signal, async (options) => {
        const input = replacePluginSchema.parse(body);
        return receipt(
          await api.replacePlugin(path(id), input, options),
          input.operationId,
          id,
        );
      }),
    setPluginEnabled: (id, body, signal) =>
      run(signal, async (options) => {
        const input = setPluginEnabledSchema.parse(body);
        return receipt(
          await api.setPluginEnabled(path(id), input, options),
          input.operationId,
          id,
        );
      }),
    removePlugin: (id, body, signal) =>
      run(signal, async (options) => {
        const input = removePluginSchema.parse(body);
        return receipt(
          await api.removePlugin(path(id), input, options),
          input.operationId,
          id,
        );
      }),
    resolvePlugin: (id, body, signal) =>
      run(signal, async (options) => {
        const input = resolvePluginSchema.parse(body);
        const target = pluginTargetSchema.parse(
          await api.resolvePlugin(path(id), input, options),
        );
        if (
          target.installationId !== id ||
          target.version !== input.expectedVersion
        )
          throw new ApiError("validation", "应用打开目标不匹配");
        return target;
      }),
    getPluginOperation: (id, signal) =>
      run(signal, async (options) => {
        const { operationId } = pluginOperationParamsSchema.parse({
          operationId: id,
        });
        return receipt(
          await api.getPluginOperation(operationId, options),
          operationId,
        );
      }),
  };
}
