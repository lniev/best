import { useLayoutEffect, useRef, useState } from "react";
import { BookOpen, RefreshCw, Settings, X } from "lucide-react";
import type { LocalSkillSummary, LocalSkillDetail } from "@best/contracts";
import type { useLocalSkills } from "../../_hooks/use-local-skills";
import shared from "./skill-directory.module.css";
import styles from "./local-skill-directory.module.css";

export type LocalSkills = ReturnType<typeof useLocalSkills>;

type ReadState = {
  row: LocalSkillSummary;
  detail: LocalSkillDetail | null;
  error: string | null;
};

type SettingsState = {
  row: LocalSkillSummary;
  enabled: boolean;
  autoTrigger: boolean;
  busy: boolean;
  error: string | null;
};

export function LocalSkillRefresh({
  catalog,
  disabled,
}: {
  catalog: LocalSkills;
  disabled: boolean;
}) {
  return (
    <button
      type="button"
      className={styles.refresh}
      onClick={() => catalog.reload()}
      disabled={disabled || catalog.loading}
      aria-label="刷新本机技能"
    >
      <RefreshCw size={15} aria-hidden="true" />
      <span>刷新本机技能</span>
    </button>
  );
}

function LocalDetails({
  row,
  detail,
  error,
  onClose,
}: {
  row: LocalSkillSummary;
  detail: LocalSkillDetail | null;
  error: string | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      trigger?.focus();
    };
  }, []);

  const copy = async () => {
    if (!detail) return;
    try {
      await navigator.clipboard.writeText(detail.instructions);
      setCopied(true);
      setCopyError(false);
    } catch {
      setCopied(false);
      setCopyError(true);
    }
  };

  const titleId = `local-detail-${row.id}`;
  const shown =
    detail && detail.id === row.id && detail.revision === row.revision
      ? detail
      : null;

  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <div className={styles.head}>
        <h3 id={titleId}>
          <bdi>{row.name}</bdi>
        </h3>
        <button
          type="button"
          className={styles.close}
          onClick={onClose}
          aria-label="关闭"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.body}>
        <dl className={styles.meta}>
          <dt>标识</dt>
          <dd>
            <bdi>{row.slug}</bdi>
          </dd>
          <dt>来源</dt>
          <dd title={row.sources.join(" · ")}>
            <bdi>{row.sources.join(" · ")}</bdi>
          </dd>
        </dl>
        {row.description && (
          <p className={styles.desc}>
            <bdi>{row.description}</bdi>
          </p>
        )}
        {!shown && !error && (
          <p className={styles.note} role="status">
            正在读取指令…
          </p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        {shown && (
          <>
            <pre
              className={styles.instructions}
              tabIndex={0}
              aria-label="技能指令"
            >
              {shown.instructions}
            </pre>
            <div className={styles.copy}>
              <button type="button" className={styles.copyBtn} onClick={copy}>
                复制指令
              </button>
              {copied && (
                <span className={styles.ok} role="status">
                  已复制
                </span>
              )}
              {copyError && (
                <span className={styles.error} role="alert">
                  复制失败，请在指令区域手动选择文本。
                </span>
              )}
            </div>
          </>
        )}
      </div>
      <p className={styles.footer}>仅保存在本机，未上传。</p>
    </dialog>
  );
}

function isEnabled(row: LocalSkillSummary): boolean {
  return row.enabled !== false;
}

function isAutoTrigger(row: LocalSkillSummary): boolean {
  return isEnabled(row) && row.autoTrigger === true;
}

function LocalSettings({
  row,
  enabled,
  autoTrigger,
  busy,
  error,
  onToggleEnabled,
  onToggleAuto,
  onCancel,
  onSave,
}: {
  row: LocalSkillSummary;
  enabled: boolean;
  autoTrigger: boolean;
  busy: boolean;
  error: string | null;
  onToggleEnabled: () => void;
  onToggleAuto: () => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const trigger =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      trigger?.focus();
    };
  }, []);

  const titleId = `local-settings-${row.id}`;
  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <div className={styles.head}>
        <h3 id={titleId}>
          <bdi>{row.name}</bdi>
        </h3>
        <button
          type="button"
          className={styles.close}
          onClick={onCancel}
          disabled={busy}
          aria-label="关闭"
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className={styles.body}>
        <div className={styles.switchRow}>
          <span className={styles.switchLabel}>启用技能</span>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="启用技能"
            className={styles.switch}
            data-checked={enabled}
            disabled={busy}
            onClick={onToggleEnabled}
          >
            <span className={styles.thumb} />
          </button>
        </div>
        <div className={styles.switchRow}>
          <span className={styles.switchLabel}>允许自动使用</span>
          <button
            type="button"
            role="switch"
            aria-checked={autoTrigger}
            aria-label="允许自动使用"
            className={styles.switch}
            data-checked={autoTrigger}
            disabled={busy || !enabled}
            onClick={onToggleAuto}
          >
            <span className={styles.thumb} />
          </button>
        </div>
        <p className={styles.note}>
          仅保存在本机，仅影响 Best。
        </p>
        <p className={styles.note}>
          默认由你手动选择。开启后，桌面 Agent
          可以按需把技能正文和参考文档交给当前模型。技能更新后需要重新开启。
        </p>
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
      </div>
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.copyBtn}
          onClick={onCancel}
          disabled={busy}
        >
          取消
        </button>
        <button
          type="button"
          className={styles.primary}
          onClick={onSave}
          disabled={busy}
        >
          {busy ? "保存中…" : "保存"}
        </button>
      </div>
    </dialog>
  );
}

export function LocalSkillDirectory({
  catalog,
  search,
  disabled,
  clear,
}: {
  catalog: LocalSkills;
  search: string;
  disabled: boolean;
  clear: () => void;
}) {
  const [read, setRead] = useState<ReadState>();
  const [settings, setSettings] = useState<SettingsState>();

  const sequence = useRef(0);
  const settingsSeq = useRef(0);

  useLayoutEffect(
    () => () => {
      sequence.current += 1;
      settingsSeq.current += 1;
    },
    [],
  );

  async function open(row: LocalSkillSummary): Promise<void> {
    if (disabled || catalog.loading || !!catalog.error || !catalog.available)
      return;
    const seq = ++sequence.current;
    setRead({ row, detail: null, error: null });
    try {
      const detail = await catalog.read(row);
      if (sequence.current !== seq) return;
      if (detail.id !== row.id || detail.revision !== row.revision) {
        throw new Error("mismatch");
      }
      setRead({ row, detail, error: null });
    } catch {
      if (sequence.current !== seq) return;
      setRead({
        row,
        detail: null,
        error: "无法读取当前版本，请刷新本机技能后重试。",
      });
    }
  }

  function close(): void {
    sequence.current += 1;
    setRead(undefined);
  }

  function openSettings(row: LocalSkillSummary): void {
    if (
      disabled ||
      catalog.loading ||
      !!catalog.error ||
      !catalog.available ||
      !catalog.canConfigure
    )
      return;
    settingsSeq.current += 1;
    setSettings({
      row,
      enabled: isEnabled(row),
      autoTrigger: isAutoTrigger(row),
      busy: false,
      error: null,
    });
  }

  function closeSettings(): void {
    settingsSeq.current += 1;
    setSettings(undefined);
  }

  async function saveSettings(): Promise<void> {
    if (!settings || settings.busy || !catalog.canConfigure) return;
    const seq = ++settingsSeq.current;
    const { row, enabled } = settings;
    const autoTrigger = enabled && settings.autoTrigger;
    setSettings((prev) =>
      prev ? { ...prev, busy: true, error: null } : prev,
    );
    try {
      await catalog.configure(row, enabled, autoTrigger);
      if (settingsSeq.current !== seq) return;
      setSettings(undefined);
    } catch {
      if (settingsSeq.current !== seq) return;
      setSettings((prev) =>
        prev ? { ...prev, busy: false, error: "保存设置失败，请重试。" } : prev,
      );
    }
  }

  const current =
    read && catalog.available && !catalog.loading && !catalog.error
      ? catalog.skills.find(
          (item) =>
            item.id === read.row.id && item.revision === read.row.revision,
        )
      : undefined;

  if (read && !current) {
    setRead(undefined);
  }

  const currentSettings =
    settings &&
    catalog.canConfigure &&
    catalog.available &&
    !catalog.loading &&
    !catalog.error
      ? catalog.skills.find(
          (item) =>
            item.id === settings.row.id &&
            item.revision === settings.row.revision,
        )
      : undefined;

  if (settings && !currentSettings) {
    setSettings(undefined);
  }

  const q = search.trim().toLowerCase();
  const rows = catalog.skills.filter((item) => {
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.slug.toLowerCase().includes(q) ||
      (item.description ?? "").toLowerCase().includes(q) ||
      (item.sources ?? []).some((source) => source.toLowerCase().includes(q))
    );
  });
  const count = rows.length;
  return (
    <section className={styles.panel} aria-labelledby="local-skill-heading">
      <div className={styles.header}>
        <h2 id="local-skill-heading">本机技能</h2>
        {!catalog.loading && !catalog.error && (
          <span className={styles.count}>
            {count}
            {catalog.truncated ? "+" : ""}
          </span>
        )}
      </div>
      <p className={styles.note}>
        {catalog.canConfigure
          ? "查看本机安装的 SKILL.md，可设置是否启用及允许自动使用，不会上传到账号。"
          : "只读查看本机安装的 SKILL.md，不会上传到账号。"}
      </p>
      {catalog.truncated && (
        <p className={styles.note} role="status">
          本机技能数量超出显示上限，仅展示部分结果。
        </p>
      )}
      {catalog.warnings.length > 0 && (
        <details className={styles.warnings}>
          <summary>查看 {catalog.warnings.length} 条提示</summary>
          <ul>
            {catalog.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      {catalog.loading && (
        <p className={styles.note} role="status">
          正在加载本机技能…
        </p>
      )}
      {catalog.error && (
        <p className={styles.error} role="alert">
          <span>加载本机技能失败：{catalog.error}</span>
          <button
            type="button"
            className={styles.retry}
            onClick={() => catalog.reload()}
            disabled={disabled}
          >
            重试
          </button>
        </p>
      )}
      {!catalog.loading &&
        !catalog.error &&
        rows.length === 0 &&
        (q ? (
          <div className={styles.empty}>
            <p>没有匹配“{search.trim()}”的本机技能。</p>
            <button
              type="button"
              className={styles.retry}
              onClick={clear}
              disabled={disabled}
            >
              清除搜索
            </button>
          </div>
        ) : (
          <p className={styles.note}>本机暂未安装技能。</p>
        ))}
      {rows.length > 0 && (
        <ul className={shared.grid} aria-label="本机技能列表">
          {rows.map((row) => (
            <li key={`${row.id}:${row.revision}`} className={shared.row}>
              <button
                type="button"
                className={shared.entry}
                aria-haspopup="dialog"
                disabled={
                  disabled ||
                  catalog.loading ||
                  !!catalog.error ||
                  !catalog.available
                }
                onClick={() => open(row)}
              >
                <span className={shared.icon} data-tone="green">
                  <BookOpen aria-hidden="true" />
                </span>
                <span className={shared.detail}>
                  <span className={shared.name}>
                    <bdi>{row.name}</bdi>
                    {catalog.canConfigure && (
                      <small
                        className={styles.modeLabel}
                        data-auto={isAutoTrigger(row)}
                      >
                        {!isEnabled(row)
                          ? "已停用"
                          : isAutoTrigger(row)
                            ? "自动"
                            : "仅手动"}
                      </small>
                    )}
                  </span>
                  <bdi className={shared.description}>
                    {row.description || row.slug}
                  </bdi>
                  <bdi
                    className={styles.source}
                    title={row.sources.join(" · ")}
                  >
                    {row.sources.join(" · ")}
                  </bdi>
                </span>
              </button>
              {catalog.canConfigure && (
                <button
                  type="button"
                  className={styles.gear}
                  aria-label={`设置 ${row.name}`}
                  aria-haspopup="dialog"
                  disabled={
                    disabled ||
                    catalog.loading ||
                    !!catalog.error ||
                    !catalog.available
                  }
                  onClick={() => openSettings(row)}
                >
                  <Settings size={16} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {read && current && (
        <LocalDetails
          key={`${current.id}${current.revision}`}
          row={current}
          detail={read.detail}
          error={read.error}
          onClose={close}
        />
      )}
      {settings && currentSettings && (
        <LocalSettings
          key={`${currentSettings.id}:${currentSettings.revision}`}
          row={currentSettings}
          enabled={settings.enabled}
          autoTrigger={settings.autoTrigger}
          busy={settings.busy}
          error={settings.error}
          onToggleEnabled={() =>
            setSettings((prev) =>
              prev
                ? {
                    ...prev,
                    enabled: !prev.enabled,
                    autoTrigger: prev.enabled ? false : prev.autoTrigger,
                  }
                : prev,
            )
          }
          onToggleAuto={() =>
            setSettings((prev) =>
              prev && prev.enabled
                ? { ...prev, autoTrigger: !prev.autoTrigger }
                : prev,
            )
          }
          onCancel={closeSettings}
          onSave={() => void saveSettings()}
        />
      )}
    </section>
  );
}
