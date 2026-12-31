import { useCallback, useEffect, useRef, useState } from "react";
import { FolderInput, RefreshCw, Trash2, ShieldCheck, X } from "lucide-react";
import type {
  BackendGrant,
  BackendPermission,
  BackendPluginBridge,
  BackendPluginState,
  BackendPluginSummary,
  BackendTool,
} from "@best/contracts";
import { Button, IconButton } from "@best/ui/button";
import {
  ManagementBadge, ManagementNotice, ManagementRow,
  ManagementSearch, ManagementSelect, ManagementSwitch,
} from "@best/workspace/management";
import styles from "./panel.module.css";

const PERMISSIONS: readonly BackendPermission[] = ["project.read", "project.write", "network"];
const PERMISSION_LABEL: Record<BackendPermission, string> = {
  "project.read": "读取项目文件",
  "project.write": "写入项目文件",
  network: "访问网络",
};
const PERMISSION_DESC: Record<BackendPermission, string> = {
  "project.read": "读取所选项目中的文件内容。",
  "project.write": "可覆盖或删除所选项目中的文件。",
  network: "可联网，数据可能被外发。",
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function shortDigest(digest: string): string {
  return `${digest.slice(0, 12)}…`;
}

function runtimeLabel(runtime: "node" | "python"): string {
  return runtime === "node" ? "Node" : "Python";
}

function toolPermissions(tool: BackendTool): BackendPermission[] {
  return tool.permissions ?? [];
}

interface Draft {
  projectId: string;
  tools: string[];
  permissions: BackendPermission[];
}

function draftFromGrant(grant: BackendGrant | null, fallbackProject: string): Draft {
  return {
    projectId: grant?.projectId ?? fallbackProject,
    tools: grant?.tools ?? [],
    permissions: grant?.permissions ?? [],
  };
}

function defaultProjectFor(state: BackendPluginState | null): string {
  const authorized = (state?.projects ?? []).filter((p) => p.authorized);
  if (state?.activeProjectId && authorized.some((p) => p.id === state.activeProjectId)) {
    return state.activeProjectId;
  }
  return authorized[0]?.id ?? "";
}

export function BackendPlugins({ bridge, userId }: { bridge: BackendPluginBridge; userId: number }) {
  const [state, setState] = useState<BackendPluginState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const seq = useRef(0);

  const run = useCallback(
    async (input: Parameters<BackendPluginBridge["request"]>[0]): Promise<boolean> => {
      const id = ++seq.current;
      setBusy(true);
      setError(null);
      try {
        const next = await bridge.request(input, userId);
        if (next.userId !== userId) throw new Error("登录账号已变化，请重新打开插件中心");
        if (id !== seq.current) return false;
        setState(next);
        return true;
      } catch (err) {
        if (id !== seq.current) return false;
        setError(err instanceof Error ? err.message : "操作失败");
        return false;
      } finally {
        if (id === seq.current) setBusy(false);
      }
    },
    [bridge, userId],
  );

  useEffect(() => {
    let live = true;
    queueMicrotask(() => {
      if (live) void run({ op: "list" });
    });
    return () => {
      live = false;
      seq.current += 1;
    };
  }, [run]);

  const projects = state?.projects ?? [];
  const defaultProjectId = defaultProjectFor(state);
  const currentProject = projects.find((p) => p.id === defaultProjectId);

  const q = query.trim().toLowerCase();
  const plugins = (state?.plugins ?? []).filter((p) => !q || p.manifest.name.toLowerCase().includes(q));

  const preview = state?.preview;
  const existing = preview
    ? state?.plugins.find((p) => p.manifest.id === preview.manifest.id)
    : undefined;

  const closeEditor = () => {
    setEditingId(null);
    setDraft(null);
  };

  const openEditor = (plugin: BackendPluginSummary) => {
    const grant = plugin.grants.find((g) => g.projectId === defaultProjectId) ?? null;
    setEditingId(plugin.manifest.id);
    setDraft(draftFromGrant(grant, defaultProjectId));
  };

  const saveGrant = async (plugin: BackendPluginSummary) => {
    if (!draft || !draft.projectId) return;
    const expected = plugin.grants.find((g) => g.projectId === draft.projectId) ?? null;
    const grant: BackendGrant = {
      projectId: draft.projectId,
      tools: draft.tools,
      permissions: draft.permissions,
    };
    const ok = await run({
      op: "grant",
      id: plugin.manifest.id,
      digest: plugin.digest,
      grant,
      expected,
    });
    if (ok) closeEditor();
  };

  const toggleTool = (tool: BackendTool) => {
    if (!draft) return;
    const has = draft.tools.includes(tool.name);
    const tools = has ? draft.tools.filter((t) => t !== tool.name) : [...draft.tools, tool.name];
    setDraft({ ...draft, tools });
  };

  const togglePermission = (perm: BackendPermission) => {
    if (!draft) return;
    const has = draft.permissions.includes(perm);
    const permissions = has ? draft.permissions.filter((p) => p !== perm) : [...draft.permissions, perm];
    setDraft({ ...draft, permissions });
  };

  const clearGrant = async (plugin: BackendPluginSummary) => {
    if (!draft) return;
    const expected = plugin.grants.find((g) => g.projectId === draft.projectId) ?? null;
    if (!expected) return;
    const grant: BackendGrant = { projectId: draft.projectId, tools: [], permissions: [] };
    const ok = await run({
      op: "grant",
      id: plugin.manifest.id,
      digest: plugin.digest,
      grant,
      expected,
    });
    if (ok) closeEditor();
  };

  const renderEditor = (plugin: BackendPluginSummary) => {
    if (!draft) return null;
    const declared = new Set<BackendPermission>();
    for (const tool of plugin.manifest.tools) for (const p of toolPermissions(tool)) declared.add(p);
    const declaredList = PERMISSIONS.filter((p) => declared.has(p));
    const selectedProject = projects.find((p) => p.id === draft.projectId);
    const projectAuthorized = selectedProject?.authorized ?? false;
    const selectedTools = plugin.manifest.tools.filter((t) => draft.tools.includes(t.name));
    const requiredBySelected = new Set<BackendPermission>();
    for (const tool of selectedTools) for (const p of toolPermissions(tool)) requiredBySelected.add(p);
    const effectivePermissions = draft.permissions.filter((p) => requiredBySelected.has(p));
    return (
      <div className={styles.editor}>
        <div className={styles.editorHead}>
          <strong>管理权限 · {plugin.manifest.name}</strong>
          <IconButton type="button" aria-label="关闭" onClick={closeEditor}>
            <X aria-hidden />
          </IconButton>
        </div>
        <label className={styles.field}>
          <span>项目</span>
          <ManagementSelect
            disabled={busy}
            value={draft.projectId}
            onChange={(e) => {
              const value = e.target.value;
              const grant = plugin.grants.find((g) => g.projectId === value) ?? null;
              setDraft(draftFromGrant(grant, value));
            }}
          >
            {projects.map((p) => (
              <option key={p.id} value={p.id} disabled={!p.authorized}>
                {p.name}
                {p.authorized ? "" : "（未授权）"}
              </option>
            ))}
          </ManagementSelect>
        </label>
        {!projectAuthorized && <p className={styles.warn}>请先在聊天中添加并授权一个项目。</p>}
        <div className={styles.section}>
          <span className={styles.sectionTitle}>工具</span>
          {plugin.manifest.tools.map((tool) => {
            const perms = toolPermissions(tool);
            const missing = perms.filter((p) => !draft.permissions.includes(p));
            const checked = draft.tools.includes(tool.name);
            const usable = checked && missing.length === 0;
            return (
              <label key={tool.name} className={styles.toolRow}>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={checked}
                  onChange={() => toggleTool(tool)}
                />
                <span className={styles.toolText}>
                  <span className={styles.toolName}>{tool.name}</span>
                  <span className={styles.toolDesc}>{tool.description}</span>
                  {perms.length === 0 && <span className={styles.hint}>无依赖权限</span>}
                  {checked && missing.length > 0 && (
                    <span className={styles.warn}>
                      还需{missing.map((p) => PERMISSION_LABEL[p]).join("、")}
                    </span>
                  )}
                  {usable && <span className={styles.ok}>可用</span>}
                </span>
              </label>
            );
          })}
        </div>
        <div className={styles.section}>
          <span className={styles.sectionTitle}>权限</span>
          {declaredList.length === 0 && <p className={styles.hint}>该插件未声明权限。</p>}
          {declaredList.map((perm) => (
            <label key={perm} className={styles.permRow}>
              <input
                type="checkbox"
                disabled={busy}
                checked={draft.permissions.includes(perm)}
                onChange={() => togglePermission(perm)}
              />
              <span className={styles.toolText}>
                <span className={styles.toolName}>{PERMISSION_LABEL[perm]}</span>
                <span className={styles.toolDesc}>{PERMISSION_DESC[perm]}</span>
              </span>
            </label>
          ))}
        </div>
        <p className={styles.hint}>
          {effectivePermissions.length === 0
            ? "所选工具没有文件和网络权限。"
            : "所选工具可使用的权限包括" +
              effectivePermissions.map((p) => PERMISSION_LABEL[p]).join("、") +
              "。"}
        </p>
        <p className={styles.hint}>结果会发送给所选 Agent 和模型。</p>
        <div className={styles.editorActions}>
          <Button
            type="button"
            variant="default"
            disabled={busy || !projectAuthorized}
            onClick={() => void saveGrant(plugin)}
          >
            保存
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy || !plugin.grants.some((g) => g.projectId === draft.projectId)}
            onClick={() => void clearGrant(plugin)}
          >
            清除此项目授权
          </Button>
        </div>
      </div>
    );
  };

  return (
    <div className={styles.panel}>
      <header className={styles.header}>
        <div>
          <h2 className={styles.title}>本机后端</h2>
          <p className={styles.subtitle}>按项目授权 Agent 调用本机工具。停用会清除所有项目授权。</p>
        </div>
        <div className={styles.headerActions}>
          <IconButton
            type="button"
            disabled={busy}
            onClick={() => {
              closeEditor();
              void run({ op: "list" });
            }}
            aria-label="刷新"
          >
            <RefreshCw aria-hidden />
          </IconButton>
          <Button
            type="button"
            variant="default"
            disabled={busy || !state?.available}
            onClick={() => {
              closeEditor();
              void run({ op: "preview" });
            }}
          >
            <FolderInput aria-hidden /> 导入目录
          </Button>
        </div>
      </header>

      {error && (
        <ManagementNotice tone="danger">{error}</ManagementNotice>
      )}

      {preview && (
        <section className={styles.preview}>
          <div className={styles.previewHead}>
            <strong>{preview.manifest.name}</strong>
            <ManagementBadge>未启动 · 未上传</ManagementBadge>
          </div>
          {preview.manifest.description && (
            <span className={styles.toolDesc}>{preview.manifest.description}</span>
          )}
          <dl className={styles.meta}>
            <div>
              <dt>版本</dt>
              <dd>{preview.manifest.packageVersion}</dd>
            </div>
            <div>
              <dt>条目</dt>
              <dd>{preview.manifest.backend.entry}</dd>
            </div>
            <div>
              <dt>运行时</dt>
              <dd>{runtimeLabel(preview.manifest.backend.runtime)}</dd>
            </div>
            <div>
              <dt>文件大小</dt>
              <dd>{formatBytes(preview.bytes)}</dd>
            </div>
            <div>
              <dt>指纹</dt>
              <dd title={preview.digest}>{shortDigest(preview.digest)}</dd>
            </div>
          </dl>
          <div className={styles.previewTools}>
            {preview.manifest.tools.map((tool) => (
              <details key={tool.name} className={styles.chip}>
                <summary>{tool.name}</summary>
                <span className={styles.toolDesc}>{tool.description}</span>
                <span className={styles.hint}>
                  所需权限：
                  {toolPermissions(tool).length === 0
                    ? "无"
                    : toolPermissions(tool)
                        .map((p) => PERMISSION_LABEL[p])
                        .join("、")}
                </span>
              </details>
            ))}
          </div>
          <p className={styles.hint}>
            确认安装后默认停用。启用并授权工具后，Agent 才能调用。停用会清除所有项目授权。
          </p>
          {existing && <p className={styles.warn}>同 id 已安装，升级后将重置该插件的权限。</p>}
          <div className={styles.previewActions}>
            <Button
              type="button"
              variant="default"
              disabled={busy}
              onClick={() => {
                closeEditor();
                void run({ op: "install", ticket: preview.ticket });
              }}
            >
              确认安装
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                closeEditor();
                void run({ op: "discard", ticket: preview.ticket });
              }}
            >
              取消
            </Button>
          </div>
        </section>
      )}

      <ManagementSearch label="按名称搜索" value={query} onChange={setQuery} />
      {state && !state.available && (
        <ManagementNotice tone="warning">{state.reason ?? "本机后端当前不可用。"}</ManagementNotice>
      )}
      {plugins.length === 0 && state?.available && (
        <ManagementNotice>{q ? "未找到匹配的本机后端插件。" : "暂无已安装的本机后端插件。"}</ManagementNotice>
      )}
      <ul className={styles.list}>
        {plugins.map((plugin) => {
          const { manifest } = plugin;
          const grant = plugin.grants.find((g) => g.projectId === defaultProjectId);
          const usableCount = manifest.tools.filter((tool) => {
            if (!grant || !grant.tools.includes(tool.name)) return false;
            return toolPermissions(tool).every((p) => grant.permissions.includes(p));
          }).length;
          const editing = editingId === manifest.id;
          return (
            <li key={manifest.id}>
              <ManagementRow
                title={manifest.name}
                icon={<span className={styles.runtime} title={runtimeLabel(manifest.backend.runtime)}>
                  {manifest.backend.runtime === "node" ? "JS" : "PY"}
                </span>}
                badges={!plugin.enabled && <ManagementBadge>未启用</ManagementBadge>}
                description={`v${manifest.packageVersion} · ${plugin.enabled
                  ? defaultProjectId
                    ? `${currentProject?.name} · 可用工具 ${usableCount}/${manifest.tools.length}`
                    : "尚无已授权的项目"
                  : runtimeLabel(manifest.backend.runtime)}`}
                actions={
                  <>
                    <IconButton
                      type="button"
                      aria-label={`管理 ${manifest.name} 权限`}
                      aria-expanded={editing}
                      title={plugin.enabled ? "管理项目授权" : "请先启用插件"}
                      disabled={busy || !plugin.enabled}
                      onClick={() => (editing ? closeEditor() : openEditor(plugin))}
                    >
                      <ShieldCheck aria-hidden />
                    </IconButton>
                    <IconButton
                      type="button"
                      variant="destructive"
                      aria-label={`删除 ${manifest.name}`}
                      disabled={busy}
                      onClick={() => {
                        closeEditor();
                        void run({ op: "remove", id: manifest.id, digest: plugin.digest });
                      }}
                    >
                      <Trash2 aria-hidden />
                    </IconButton>
                    <ManagementSwitch
                      title={plugin.enabled ? "停用并清除所有项目授权" : "启用插件"}
                      checked={plugin.enabled}
                      label={`启用 ${manifest.name}`}
                      disabled={busy}
                      onCheckedChange={enabled => {
                        closeEditor();
                        void run({ op: "enable", id: manifest.id, digest: plugin.digest, enabled });
                      }}
                    />
                  </>
                }
              >
                {editing && renderEditor(plugin)}
              </ManagementRow>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
