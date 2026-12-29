import {
  pluginRevisionSummary,
  staticPluginInstallationV2Schema,
  type PluginCatalogSnapshotV2,
  type PluginReceipt,
} from "@best/contracts";
import type { PluginManagement } from "../_components/plugins/plugin-management";
import type { PluginApi } from "../_lib/plugin-api";
import {
  PluginImportError,
  type PluginImportPreview,
  type PluginImporter,
} from "../_lib/plugin-import";
import {
  PluginPreviewError,
  type createPluginCatalog,
} from "./use-workspace-plugin-catalog";

type ImportActions = Pick<
  PluginManagement,
  | "packageSupported"
  | "previewPackage"
  | "cancelPackage"
  | "installPackage"
  | "upgradePackage"
>;

const chooseAgain = "预览已失效，请核对最新目录后重新选择静态包。";

function matchesUpload(
  before: PluginCatalogSnapshotV2,
  preview: PluginImportPreview,
  receipt: PluginReceipt,
  after: PluginCatalogSnapshotV2,
) {
  const previous = preview.previous;
  const item = after.list.find(
    ({ installationId }) => installationId === receipt.installationId,
  );
  if (
    !item ||
    !("source" in item) ||
    receipt.catalogVersion <= before.catalogVersion ||
    (!previous && receipt.catalogVersion !== before.catalogVersion + 1) ||
    after.catalogVersion < receipt.catalogVersion ||
    (previous
      ? item.installationId !== previous.installationId
      : before.list.some(
          (old) => old.installationId === item.installationId,
        )) ||
    before.list.some(
      (old) => "revisionId" in old && old.revisionId === item.revisionId,
    )
  )
    return false;
  // The receipt contains no revision. Require a fresh revision and the exact
  // version, enabled state, digest and normalized summary on this installation.
  const expected = staticPluginInstallationV2Schema.parse({
    ...pluginRevisionSummary(preview),
    installationId: receipt.installationId,
    source: preview.source,
    icon: null,
    version: (previous?.version ?? 0) + 1,
    enabled: previous?.enabled ?? false,
    removing: false,
    revisionId: item.revisionId,
    pluginId: preview.manifest.id,
    packageVersion: preview.manifest.packageVersion,
    packageDigest: preview.digest,
  });
  return JSON.stringify(expected) === JSON.stringify(item);
}

export function createWorkspacePluginImport(
  api: Pick<
    PluginApi,
    | "installPluginPackage"
    | "upgradePluginPackage"
    | "installPluginPackageV2"
    | "upgradePluginPackageV2"
  >,
  catalog: ReturnType<typeof createPluginCatalog>,
  importer: PluginImporter,
  packageSupported: boolean,
  login: AbortSignal,
  beginUpgrade?: (id: string, signal: AbortSignal) => Promise<() => void>,
  onWaitingChange?: (waiting: boolean) => void,
): ImportActions & { cancelWait(): void } {
  let pending: AbortController | undefined;
  let waiting = false;
  function setWaiting(next: boolean) {
    if (waiting === next) return;
    waiting = next;
    onWaitingChange?.(next);
  }
  function cancelWait() {
    if (waiting) pending?.abort();
  }
  function cancelPackage() {
    pending?.abort();
    importer.cancel();
  }
  login.addEventListener("abort", cancelPackage, { once: true });

  async function submit(
    preview: PluginImportPreview,
    upgrade: boolean,
    readSupport?: PluginImportPreview["readSupport"],
  ) {
    if (login.aborted || pending) return false;
    const data = catalog.management();
    const old = preview.previous;
    if (
      catalog.busy() ||
      readSupport !== preview.readSupport ||
      !packageSupported ||
      preview.blocked ||
      !preview.installable ||
      !data ||
      data.userId !== preview.userId ||
      data.catalogVersion !== preview.catalogVersion ||
      !!old !== upgrade ||
      old?.removing
    ) {
      importer.cancel();
      return catalog.conflict(chooseAgain);
    }
    const request = new AbortController();
    pending = request;
    const signal = AbortSignal.any([login, request.signal]);
    let release: (() => void) | undefined;
    try {
      const operationId = crypto.randomUUID();
      // Consume the exact preview before touching the running installation.
      // Waiting for accepted work must never hold the catalog write lock.
      const submission = await importer.confirm(
        preview,
        operationId,
        readSupport,
      );
      if (signal.aborted) return false;
      if (old?.sdk && old.enabled) {
        if (!beginUpgrade)
          return catalog.conflict("无法核验后台任务，请稍后重新选择插件包。");
        if (catalog.management() !== data || catalog.busy()) return false;
        // After the drain, closing the dialog may abort the upload but it
        // must not unblock new work while the receipt is still being checked.
        const drain = new AbortController();
        const cancel = () => {
          drain.abort();
          // Cancellation can come from dialog cleanup. Leave React's commit
          // before publishing, even if the platform is slow to acknowledge.
          queueMicrotask(() => {
            if (pending === request) setWaiting(false);
          });
        };
        signal.addEventListener("abort", cancel, { once: true });
        try {
          setWaiting(true);
          release = await beginUpgrade(
            old.installationId,
            AbortSignal.any([login, drain.signal]),
          );
        } finally {
          signal.removeEventListener("abort", cancel);
          setWaiting(false);
        }
      }
      if (signal.aborted || catalog.busy()) return false;
      return await catalog.upload(
        old?.installationId,
        async () => {
          const current = catalog.management();
          if (
            signal.aborted ||
            current !== data ||
            ("readSupport" in submission.body
              ? submission.body.readSupport
              : undefined) !== readSupport ||
            submission.body.operationId !== operationId ||
            submission.body.packageDigest !== preview.digest
          )
            throw new PluginPreviewError(chooseAgain);
          if (
            submission.kind === "install" &&
            !old &&
            submission.body.expectedCatalogVersion === current.catalogVersion
          )
            return "readSupport" in submission.body
              ? api.installPluginPackageV2(submission.body, signal)
              : api.installPluginPackage(submission.body, signal);
          if (
            submission.kind === "upgrade" &&
            old &&
            submission.installationId === old.installationId &&
            submission.body.expectedVersion === old.version &&
            submission.body.expectedRevisionId === old.revisionId &&
            current.list.some(
              (item) =>
                "revisionId" in item &&
                !item.removing &&
                item.installationId === old.installationId &&
                item.version === old.version &&
                item.revisionId === old.revisionId &&
                item.pluginId === preview.manifest.id,
            )
          ) {
            catalog.revoke(old.installationId);
            if (signal.aborted || catalog.management() !== data)
              throw new PluginPreviewError(chooseAgain);
            if ("readSupport" in submission.body)
              return api.upgradePluginPackageV2(
                old.installationId,
                submission.body,
                signal,
              );
            return api.upgradePluginPackage(
              old.installationId,
              submission.body,
              signal,
            );
          }
          throw new PluginPreviewError(chooseAgain);
        },
        operationId,
        (receipt, after) => matchesUpload(data, preview, receipt, after),
      );
    } catch (error) {
      if (signal.aborted) return false;
      importer.cancel();
      return catalog.conflict(
        error instanceof PluginImportError ? error.message : chooseAgain,
      );
    } finally {
      pending = undefined;
      release?.();
    }
  }

  return {
    packageSupported,
    async previewPackage(installationId) {
      if (login.aborted || pending || catalog.busy()) return null;
      if (!catalog.management())
        throw new Error("请先刷新插件目录再选择静态包。");
      try {
        const preview = await importer.choose(installationId);
        return login.aborted ? null : preview;
      } catch (error) {
        if (login.aborted) return null;
        if (error instanceof PluginImportError) throw error;
        throw new Error("无法读取静态包，请重新选择目录。");
      }
    },
    cancelPackage,
    cancelWait,
    installPackage: (preview, mode) => submit(preview, false, mode),
    upgradePackage: (preview, mode) => submit(preview, true, mode),
  };
}
