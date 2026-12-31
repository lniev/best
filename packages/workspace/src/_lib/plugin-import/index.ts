import {
  checkPluginPackageUpgrade,
  comparePluginVersions,
  installPluginPackageSchema,
  installPluginPackageV2Schema,
  pluginCatalogSnapshotV2Schema,
  PluginPackageError,
  pluginReadPackageSummary,
  upgradePluginPackageSchema,
  upgradePluginPackageV2Schema,
  validatePluginPackage,
  type InstallPluginPackage,
  type InstallPluginPackageV2,
  type PluginCatalogSnapshotV2,
  type PluginPackageInputFile,
  type PluginPackagePreview,
  type PluginReadDeclaration,
  type StaticPluginInstallationV2,
  type UpgradePluginPackage,
  type UpgradePluginPackageV2,
} from "@best/contracts";
import { PluginImportError, readDirectory, selectDirectory } from "./directory";

export { pluginDirectoryNotice, PluginImportError } from "./directory";

export type PluginImportPreview = Omit<PluginPackagePreview, "files"> & {
  source: "directory";
  userId: number;
  catalogVersion: number;
  previous: StaticPluginInstallationV2 | null;
  readDeclaration?: PluginReadDeclaration;
  readSupport?: UpgradePluginPackageV2["readSupport"];
  losesPin: boolean;
  blocked: string | null;
};

export type PluginImportSubmission =
  | { kind: "install"; body: InstallPluginPackage | InstallPluginPackageV2 }
  | {
      kind: "upgrade";
      installationId: string;
      body: UpgradePluginPackage | UpgradePluginPackageV2;
    };

export type PluginImporter = {
  choose(installationId?: string): Promise<PluginImportPreview | null>;
  cancel(): void;
  confirm(
    preview: PluginImportPreview,
    operationId: string,
    readSupport?: PluginImportPreview["readSupport"],
  ): Promise<PluginImportSubmission>;
};

type Snapshot = {
  preview: PluginImportPreview;
  files: PluginPackageInputFile[];
  pinsVersion: number;
  pinned: boolean;
};

function stale() {
  return new PluginImportError(
    "stale",
    "登录、目录或预览已变化，请重新选择插件目录。",
  );
}

function present(error: unknown) {
  if (error instanceof PluginImportError) return error;
  if (error instanceof PluginPackageError)
    return new PluginImportError(error.code, error.message);
  return new PluginImportError(
    "read",
    "无法读取或核验插件包，请检查文件与读取权限后重新选择。",
  );
}

// Only apply to isolated JSON projections. Never freeze the caller's catalog,
// or expose mutable bytes in UI state.
export function freezePluginSnapshot<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezePluginSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

function previousFor(catalog: PluginCatalogSnapshotV2, id: string) {
  return (
    catalog.list.find(
      (item): item is StaticPluginInstallationV2 =>
        "source" in item && item.source === "directory" && item.pluginId === id,
    ) ?? null
  );
}

function problem(
  pack: PluginPackagePreview,
  previous: StaticPluginInstallationV2 | null,
) {
  if (pack.manifest.skills?.length)
    return "暂不支持同步随包技能，请选择不含技能的插件包。";
  if (previous?.removing) return "旧插件正在移除，请完成清理后再导入。";
  if (previous) {
    const order = comparePluginVersions(
      pack.manifest.packageVersion,
      previous.packageVersion,
    );
    if (order < 0) return "所选版本低于已安装版本，不能降级。";
    if (!order)
      return previous.packageDigest === pack.digest
        ? "该版本已安装。"
        : "版本号相同但内容不同，请使用更高版本，不能覆盖已安装的修订。";
  }
  if (pack.unsupported.includes("host"))
    return (
      "需要 Everon 插件宿主 " + pack.manifest.minHostVersion + " 或更高版本。"
    );
  return pack.installable
    ? null
    : "没有受支持的工作区入口或聊天面板，仅可预览。";
}

// Unrecognized declarations retain their original unsupported projection.
// An existing registration may only be removed by a tool-free upgrade.
function registration(
  pack: PluginPackagePreview,
  previous: StaticPluginInstallationV2 | null,
): Pick<
  PluginImportPreview,
  "readSupport" | "readDeclaration" | "unsupported" | "blocked"
> {
  const blocked = problem(pack, previous);
  if (!blocked && pack.manifest.tools?.length) {
    try {
      const { readDeclaration } = pluginReadPackageSummary(pack);
      if (readDeclaration)
        return {
          readSupport: "remote-read-v1",
          readDeclaration,
          unsupported: [],
          blocked,
        };
    } catch (error) {
      if (!(error instanceof PluginPackageError)) throw error;
    }
  }
  const original = { unsupported: pack.unsupported, blocked };
  if (blocked || !previous?.readDeclaration) return original;
  if (pack.manifest.tools?.length || pack.manifest.mcp?.length)
    return {
      ...original,
      blocked: "无法核对新版只读工具声明，请检查插件包后重新选择。",
    };
  return { ...original, readSupport: "none-v1" };
}

function base64(bytes: Uint8Array) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(binary);
}

function submission(
  preview: PluginImportPreview,
  operationId: string,
  pack: PluginPackagePreview,
): PluginImportSubmission {
  const next = registration(pack, preview.previous);
  if (
    next.blocked ||
    next.readSupport !== preview.readSupport ||
    JSON.stringify(next.readDeclaration) !==
      JSON.stringify(preview.readDeclaration)
  )
    throw stale();
  const input = {
    ...(next.readSupport && { readSupport: next.readSupport }),
    operationId,
    source: preview.source,
    packageDigest: pack.digest,
    files: pack.files.map(({ path, bytes }) => ({
      path,
      base64: base64(bytes),
    })),
  };
  if (preview.previous) {
    const { installationId, version, revisionId } = preview.previous;
    const body = (
      next.readSupport
        ? upgradePluginPackageV2Schema
        : upgradePluginPackageSchema
    ).safeParse({
      ...input,
      expectedVersion: version,
      expectedRevisionId: revisionId,
    });
    if (!body.success) throw stale();
    checkPluginPackageUpgrade(preview.previous, body.data);
    return freezePluginSnapshot({
      kind: "upgrade",
      installationId,
      body: body.data,
    });
  }
  const body = (
    next.readSupport ? installPluginPackageV2Schema : installPluginPackageSchema
  ).safeParse({
    ...input,
    expectedCatalogVersion: preview.catalogVersion,
  });
  if (!body.success) throw stale();
  return freezePluginSnapshot({ kind: "install", body: body.data });
}

export function createPluginImporter({
  userId,
  signal,
  current,
}: {
  userId: number;
  signal: AbortSignal;
  current: () => PluginCatalogSnapshotV2 | null | undefined;
}): PluginImporter {
  let active: AbortController | undefined;
  let snapshot: Snapshot | undefined;

  function cancel() {
    snapshot = undefined;
    active?.abort();
    active = undefined;
  }
  signal.addEventListener("abort", cancel, { once: true });

  function catalog() {
    if (signal.aborted) throw stale();
    // Zod returns a detached catalog: even in-place mutations during the
    // picker must not alter the identity or revision the user is reviewing.
    const result = pluginCatalogSnapshotV2Schema.safeParse(current());
    if (!result.success || result.data.userId !== userId) throw stale();
    return result.data;
  }

  function checkCurrent({ preview, pinsVersion, pinned }: Snapshot) {
    const data = catalog();
    const previous = previousFor(data, preview.manifest.id);
    if (
      data.catalogVersion !== preview.catalogVersion ||
      data.pinsVersion !== pinsVersion ||
      JSON.stringify(previous) !== JSON.stringify(preview.previous) ||
      (previous && pinned !== data.pinnedIds.includes(previous.installationId))
    )
      throw stale();
  }

  async function choose(installationId?: string) {
    cancel();
    if (signal.aborted) return null;
    const request = new AbortController();
    active = request;
    try {
      const data = catalog();
      if (
        installationId !== undefined &&
        !data.list.some(
          (item) =>
            "source" in item &&
            item.installationId === installationId &&
            !item.removing,
        )
      )
        throw stale();
      // Called synchronously from the user's click, before the first await.
      const selected = await selectDirectory(request.signal);
      if (!selected || request.signal.aborted) return null;
      const pack = await readDirectory(selected, request.signal);
      if (request.signal.aborted) return null;
      const previous = previousFor(data, pack.manifest.id);
      if (
        installationId !== undefined &&
        previous?.installationId !== installationId
      )
        throw new PluginImportError(
          "target",
          "所选插件标识与待升级插件不同，请核对后重新选择。",
        );
      const { files, ...summary } = pack;
      const pinned =
        !!previous && data.pinnedIds.includes(previous.installationId);
      const preview: PluginImportPreview = freezePluginSnapshot({
        ...summary,
        source: "directory",
        userId,
        catalogVersion: data.catalogVersion,
        previous,
        losesPin: pinned && !pack.sidebar,
        ...registration(pack, previous),
      });
      const next: Snapshot = {
        preview,
        pinsVersion: data.pinsVersion,
        pinned,
        files: files.map((file) => ({ ...file, kind: "file" })),
      };
      checkCurrent(next);
      if (request.signal.aborted) return null;
      if (!preview.blocked) snapshot = next;
      return preview;
    } catch (error) {
      if (request.signal.aborted) return null;
      throw present(error);
    } finally {
      if (active === request && !snapshot) active = undefined;
    }
  }

  async function confirm(
    preview: PluginImportPreview,
    operationId: string,
    readSupport?: PluginImportPreview["readSupport"],
  ) {
    const request = active;
    const approved = snapshot;
    if (!request || !approved || approved.preview !== preview) throw stale();
    // Consume before awaiting. A duplicate click, failure or stale receipt
    // cannot authorize a second body from this selection.
    snapshot = undefined;
    try {
      if (readSupport !== preview.readSupport) throw stale();
      checkCurrent(approved);
      const pack = await validatePluginPackage(approved.files, preview.digest);
      if (request.signal.aborted || !pack.installable) throw stale();
      checkCurrent(approved);
      return submission(preview, operationId, pack);
    } catch (error) {
      throw present(error);
    } finally {
      if (active === request) active = undefined;
    }
  }

  return { choose, cancel, confirm };
}
