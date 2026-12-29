import { ApiError } from "@best/api-client";
import {
  legacyPluginCatalogSnapshot,
  pluginCatalogSnapshotSchema,
  pluginCatalogSnapshotV2Schema,
  pluginReceiptSchema,
  type PluginCatalogItem,
  type PluginCatalogSnapshot,
  type PluginCatalogSnapshotV2,
  type PluginReceipt,
  type PluginRef,
} from "@best/contracts";
import { freezePluginSnapshot } from "../_lib/plugin-import";
import { pluginUpgradeConflict, type PluginApi } from "../_lib/plugin-api";
import type { PluginManagement } from "../_components/plugins/plugin-management";

export const PLUGIN_LEASE_MS = 15000;

export function pluginRef({
  installationId,
  version,
}: PluginCatalogItem): PluginRef {
  return { installationId, expectedVersion: version };
}

export function findInstallation(
  data: PluginCatalogSnapshot | null,
  ref: PluginRef,
) {
  return data?.list.find(
    (item) =>
      item.installationId === ref.installationId &&
      item.version === ref.expectedVersion,
  );
}

export function visiblePins(data: PluginCatalogSnapshot) {
  const byId = new Map(data.list.map((item) => [item.installationId, item]));
  return data.pinnedIds.flatMap((id) => {
    const item = byId.get(id);
    return item?.enabled ? [item] : [];
  });
}

// Only move enabled entries through the visible slots. Disabled pins stay put.
export function movePin(
  data: PluginCatalogSnapshot,
  id: string,
  destination: string,
) {
  const ids = visiblePins(data).map((item) => item.installationId);
  const from = ids.indexOf(id);
  const to = ids.indexOf(destination);
  if (from < 0 || to < 0 || from === to) return;
  ids.splice(from, 1);
  ids.splice(to, 0, id);
  let index = 0;
  const visible = new Set(ids);
  return data.pinnedIds.map((pin) => (visible.has(pin) ? ids[index++] : pin));
}

const stale = "插件或固定顺序已变化，请核对最新目录后再操作。";
const unknown = "暂时无法确认是否已保存，请刷新目录核对后再操作。";
const managementFailed = "无法核对插件管理目录，请刷新后再选择插件包。";
const taskBusy =
  "此插件最近有任务在用，可能来自其他设备。任务结束后可能还需等待约 15 秒，请稍后重新确认升级。";
const readFailed = "无法核对插件目录，请检查连接后刷新。";
function rejection(error: unknown, upload: boolean) {
  if (!(error instanceof ApiError)) return;
  switch (error.status) {
    case 400:
      if (upload)
        return "静态包内容不符合要求，请检查清单、文件和入口后重新选择。";
      return "名称、网址或固定列表不符合要求，请检查后重试。";
    case 401:
      return "登录已失效，请重新登录。";
    case 403:
      return "此操作未获允许，请检查应用状态和网址。";
    case 404:
      return stale;
    case 409:
      if (upload)
        return "插件标识、修订或版本冲突，请核对最新目录并重新选择更高版本。";
      return "网址已登记，或其他地方已修改插件。请核对最新目录。";
    case 413:
      return "静态包过大，请检查单个文件和总大小后重新选择。";
    case 429:
      return "操作过于频繁，请稍后再试。";
  }
}

type State = Pick<
  PluginManagement,
  "data" | "loading" | "busy" | "error" | "catalogV2" | "packageIssue"
>;
// Local confirmation failed before the first byte was submitted.
export class PluginPreviewError extends Error {}

type Upload = {
  operationId: string;
  verify(receipt: PluginReceipt, after: PluginCatalogSnapshotV2): boolean;
};
type Write = (operationId: string) => Promise<PluginReceipt>;

export function createPluginCatalog(
  api: PluginApi,
  userId: number,
  signal: AbortSignal,
  events: {
    publish(state: State): void;
    verified(data: PluginCatalogSnapshot, started: number): void;
    invalidate(): void;
    // Execution-only consumers omit this subscription and keep V1-only reads.
    invalidateManagement?(): void;
    revoke(installationId: string): void;
    closeViews?(installationId: string): void;
    notify(): void;
  },
) {
  let data: PluginCatalogSnapshot | null = null;
  let floor = 1;
  let invalidation = 0;
  let verifiedAt = 0;
  let changing: string | undefined;
  let read: AbortController | undefined;
  let busy = false;
  let writeError: string | null = null;
  let readError: string | null = null;

  let managementData: PluginCatalogSnapshotV2 | null = null;
  let managementRead: AbortController | undefined;
  let managementError: string | null = null;
  let packageIssue: State["packageIssue"] = null;
  let upgrading: string | undefined;
  let lastExecution: PluginCatalogSnapshot | undefined;
  let lastManagement: PluginCatalogSnapshotV2 | undefined;

  // A receipt can advance the read floor while an unrelated pin is saved.
  // It cannot renew a view, nor should it end that view's existing lease.
  function authorized() {
    return !signal.aborted &&
      !readError &&
      Date.now() >= verifiedAt &&
      Date.now() < verifiedAt + PLUGIN_LEASE_MS
      ? data
      : null;
  }
  function current() {
    return data && data.catalogVersion >= floor ? authorized() : null;
  }

  function management() {
    return managementData &&
      current()?.catalogVersion === managementData.catalogVersion
      ? managementData
      : null;
  }
  function discardManagement() {
    managementRead?.abort();
    managementRead = undefined;
    managementData = null;
    events.invalidateManagement?.();
  }

  signal.addEventListener(
    "abort",
    () => {
      read?.abort();
      data = null;
      read = undefined;
      discardManagement();
    },
    { once: true },
  );

  function publish() {
    if (!signal.aborted)
      events.publish({
        data,
        catalogV2: management(),
        packageIssue,
        busy,
        loading: !!read || !!managementRead,
        error:
          [writeError, readError, managementError].filter(Boolean).join(" ") ||
          null,
      });
  }
  function fail(clear = false) {
    invalidation++;
    read?.abort();
    read = undefined;
    discardManagement();
    if (clear) data = null;
    readError = readFailed;
    events.invalidate();
    publish();
  }

  // V2 can raise the floor, never renew V1. A missing V2 route disables
  // package management only. Do not retry it on every execution heartbeat.
  async function readManagement() {
    managementRead?.abort();
    const request = new AbortController();
    managementRead = request;
    publish();
    try {
      const raw = await api.listPluginCatalogV2(
        AbortSignal.any([signal, request.signal]),
      );
      if (signal.aborted || managementRead !== request) return;
      const next = pluginCatalogSnapshotV2Schema.parse(raw);
      if (next.userId !== userId) {
        fail(true);
        return;
      }
      if (next.catalogVersion > floor) {
        floor = next.catalogVersion;
        lastManagement = next;
        fail();
        return;
      }
      if (
        next.catalogVersion < floor ||
        !current() ||
        (lastManagement?.catalogVersion === next.catalogVersion &&
          JSON.stringify(lastManagement) !== JSON.stringify(next)) ||
        JSON.stringify(legacyPluginCatalogSnapshot(next)) !==
          JSON.stringify(data)
      ) {
        discardManagement();
        managementError = managementFailed;
        return;
      }
      managementData ??= freezePluginSnapshot(next);
      lastManagement = managementData;
      managementError = null;
      return managementData;
    } catch (error) {
      if (signal.aborted || managementRead !== request) return;
      if (error instanceof ApiError && error.status === 401) {
        fail(true);
        return;
      }
      discardManagement();
      managementError = managementFailed;
    } finally {
      if (managementRead === request) managementRead = undefined;
      publish();
    }
  }

  async function refresh(force = true, recheckManagement = false) {
    if (signal.aborted || (!force && read)) return;
    read?.abort();
    const request = new AbortController();
    read = request;
    const started = Date.now();
    publish();
    try {
      const raw = await api.listPluginCatalog(
        AbortSignal.any([signal, request.signal]),
      );
      if (signal.aborted || read !== request) return;
      const next = pluginCatalogSnapshotSchema.parse(raw);
      const inconsistent =
        next.catalogVersion === lastExecution?.catalogVersion &&
        JSON.stringify(lastExecution) !== JSON.stringify(next);
      if (
        next.userId !== userId ||
        next.catalogVersion < floor ||
        inconsistent ||
        Date.now() < started ||
        Date.now() - started >= PLUGIN_LEASE_MS
      ) {
        fail(next.userId !== userId || inconsistent);
        return;
      }
      const changed = data?.catalogVersion !== next.catalogVersion;
      const recover = !authorized();
      if (changed || recover) discardManagement();
      if (changed) data = next;
      lastExecution = data ?? next;
      verifiedAt = started;
      floor = next.catalogVersion;
      readError = null;
      events.verified(next, started);
      // Release V1 immediately. Slow management reads cannot block its lease.
      read = undefined;
      publish();
      if (
        recheckManagement ||
        (events.invalidateManagement && (changed || recover))
      )
        return readManagement();
    } catch (error) {
      if (!signal.aborted && read === request)
        fail(
          error instanceof ApiError &&
            (error.status === 401 || error.kind === "validation"),
        );
    } finally {
      if (read === request) {
        read = undefined;
        publish();
      }
    }
  }
  function conflict(message = stale) {
    if (!signal.aborted && !busy) {
      packageIssue = null;
      writeError = message;
      void refresh();
    }
    return Promise.resolve(false);
  }
  async function write(
    id: string | null | undefined,
    submit: Write,
    upload?: Upload,
  ) {
    if (signal.aborted || busy || !data || (upload && upgrading)) return false;
    if (!current()) return conflict();
    // Keep an upgrade local to its installation. Disable/remove must remain
    // possible even if the upload or original receipt lookup is still pending.
    const epoch = invalidation;
    const upgrade = !!upload && !!id;
    if (upgrade) upgrading = id;
    else {
      busy = true;
      if (id) {
        changing = id;
        events.revoke(id);
      }
    }
    let issue: State["packageIssue"] = null;
    let failure: string | null = null;
    packageIssue = null;
    writeError = null;
    publish();
    try {
      const operationId = upload?.operationId ?? crypto.randomUUID();
      const matches = (receipt: PluginReceipt) =>
        pluginReceiptSchema.safeParse(receipt).success &&
        receipt.userId === userId &&
        receipt.operationId === operationId &&
        (id === undefined
          ? !!receipt.installationId
          : receipt.installationId === id);
      let receipt: PluginReceipt | undefined;
      let unconfirmed = unknown;
      let timeout = false;
      try {
        receipt = await submit(operationId);
      } catch (error) {
        if (signal.aborted) return false;
        if (error instanceof PluginPreviewError) {
          failure = error.message;
          return false;
        }
        const conflict = upgrade ? pluginUpgradeConflict(error) : undefined;
        issue = conflict ?? null;
        if (conflict === "busy") {
          // Release the local drain immediately. No timer or retry is armed.
          failure = taskBusy;
          return false;
        }
        failure = rejection(error, !!upload) ?? null;
        if (error instanceof ApiError && error.status === 503)
          unconfirmed = "静态包存储暂不可用。" + unknown;
        else if (
          upload &&
          error instanceof ApiError &&
          error.kind === "timeout"
        ) {
          timeout = true;
          unconfirmed = "上传超时。" + unknown;
        }
        if (error instanceof ApiError && error.status === 401) {
          fail(true);
          return false;
        }
      }
      if (signal.aborted) return false;
      if (!failure && (!receipt || !matches(receipt))) {
        // The server might have committed. Never retry the mutation.
        try {
          receipt = await api.getPluginOperation(operationId, signal);
        } catch (error) {
          receipt = undefined;
          if (error instanceof ApiError && error.status === 401) fail(true);
        }
        if (signal.aborted) return false;
        if (!receipt || !matches(receipt)) {
          failure = unconfirmed;
          if (upload) issue = timeout ? "timeout" : "unknown";
        }
      }
      if (receipt && !failure) {
        floor = Math.max(floor, receipt.catalogVersion);
        events.notify();
      }
      // A late receipt must not trigger reauthorization after suspension.
      const after =
        epoch === invalidation
          ? await refresh(true, !!upload && !!receipt && !failure)
          : undefined;
      if (signal.aborted || failure || !receipt) return false;
      if (upload) {
        if (
          epoch !== invalidation ||
          !after ||
          after !== management() ||
          !upload.verify(receipt, after)
        ) {
          issue = "unverified";
          failure =
            "已收到操作回执，但无法核实当前安装和修订。请刷新目录核对后再操作。";
          return false;
        }
      }
      return true;
    } catch {
      failure = unknown;
      if (upload) issue = "unknown";
      return false;
    } finally {
      if (upgrade) upgrading = undefined;
      else {
        changing = undefined;
        busy = false;
      }
      if (failure) {
        writeError = failure;
        packageIssue = issue;
      }
      publish();
    }
  }
  function pins(snapshot: PluginCatalogSnapshot, ids: string[]) {
    if (ids.length > 100)
      return conflict("最多固定 100 个应用，停用的固定项仍占位置。");
    const items = new Map(
      snapshot.list.map((item) => [item.installationId, item]),
    );
    const pins = ids.map((id) => pluginRef(items.get(id)!));
    return write(null, (operationId) =>
      api.replacePluginCatalogPins(
        { operationId, expectedPinsVersion: snapshot.pinsVersion, pins },
        signal,
      ),
    );
  }
  const actions: Pick<
    PluginManagement,
    | "refresh"
    | "create"
    | "replace"
    | "setEnabled"
    | "remove"
    | "setPinned"
    | "reorder"
  > = {
    async refresh() {
      if (!busy && !upgrading) {
        writeError = null;
        packageIssue = null;
      }
      await refresh(true, true);
    },
    create(input) {
      return write(undefined, (operationId) =>
        api.createPlugin({ ...input, operationId }, signal),
      );
    },
    replace(ref, input) {
      const item = findInstallation(data, ref);
      if (!item || !("binding" in item)) return conflict();
      return write(ref.installationId, (operationId) =>
        api.replacePlugin(
          ref.installationId,
          { ...input, operationId, expectedVersion: ref.expectedVersion },
          signal,
        ),
      );
    },
    setEnabled(ref, enabled) {
      const item = findInstallation(data, ref);
      if (!item || ("removing" in item && item.removing)) return conflict();
      return write(ref.installationId, (operationId) =>
        api.setPluginEnabled(
          ref.installationId,
          { operationId, expectedVersion: ref.expectedVersion, enabled },
          signal,
        ),
      );
    },
    remove(ref) {
      if (!findInstallation(data, ref)) return conflict();
      return write(ref.installationId, (operationId) =>
        api.removePlugin(
          ref.installationId,
          { operationId, expectedVersion: ref.expectedVersion },
          signal,
        ),
      );
    },
    setPinned(ref, pinned, version) {
      const item = findInstallation(data, ref);
      if (
        !data ||
        !item ||
        version !== data.pinsVersion ||
        (pinned &&
          (!item.enabled ||
            ("sidebarView" in item && (!item.sidebarView || item.removing)))) ||
        pinned === data.pinnedIds.includes(ref.installationId)
      )
        return conflict();
      return pins(
        data,
        pinned
          ? [...data.pinnedIds, ref.installationId]
          : data.pinnedIds.filter((id) => id !== ref.installationId),
      );
    },
    reorder(ids, version) {
      if (
        !data ||
        version !== data.pinsVersion ||
        ids.length !== data.pinnedIds.length ||
        new Set(ids).size !== ids.length
      )
        return conflict();
      const visible = new Set(
        visiblePins(data).map((item) => item.installationId),
      );
      if (
        data.pinnedIds.some((id, i) =>
          visible.has(id) ? !visible.has(ids[i]) : ids[i] !== id,
        )
      )
        return conflict();
      return pins(data, ids);
    },
  };
  return {
    actions,
    refresh,
    fail,
    conflict,
    current,
    management,
    authorized,
    verifiedAt: () => verifiedAt,
    canOpen: (id: string) => id !== changing && id !== upgrading && !!current(),
    busy: () => busy || !!upgrading,
    upload: (
      id: string | undefined,
      submit: Write,
      operationId: string,
      verify: Upload["verify"],
    ) => write(id, submit, { operationId, verify }),
    revoke: events.closeViews ?? events.revoke,
  };
}
