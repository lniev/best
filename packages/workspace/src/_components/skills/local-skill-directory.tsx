import { useLayoutEffect, useRef, useState } from "react";
import { Button, IconButton } from "@best/ui/button";
import { Dialog } from "@best/ui/dialog";
import {
  ManagementBadge,
  ManagementNotice,
  ManagementRow,
  ManagementSwitch,
} from "../management";
import { FeedbackState } from "../feedback";
import { BookOpen, RefreshCw, Settings } from "lucide-react";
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
    <Button
      type="button"
      variant="outline"
      onClick={() => catalog.reload()}
      disabled={disabled || catalog.loading}
      aria-label="刷新本机技能"
    >
      <RefreshCw size={15} aria-hidden="true" />
      刷新本机技能
    </Button>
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
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);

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

  const shown =
    detail && detail.id === row.id && detail.revision === row.revision
      ? detail
      : null;

  return (
    <Dialog
      title={<bdi>{row.name}</bdi>}
      onClose={onClose}
      size="lg"
      description="仅保存在本机，未上传。"
    >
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
              <Button type="button" variant="outline" onClick={copy}>
                复制指令
              </Button>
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
    </Dialog>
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
  return (
    <Dialog
      title={<bdi>{row.name}</bdi>}
      onClose={onCancel}
      busy={busy}
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onCancel}>
            取消
          </Button>
          <Button loading={busy} onClick={onSave}>
            {busy ? "保存中…" : "保存"}
          </Button>
        </>
      }
    >
      <div className={styles.body}>
        <ManagementRow
          title="启用技能"
          actions={
            <ManagementSwitch
              label="启用技能"
              checked={enabled}
              disabled={busy}
              onCheckedChange={onToggleEnabled}
            />
          }
        />
        <ManagementRow
          title="允许自动使用"
          actions={
            <ManagementSwitch
              label="允许自动使用"
              checked={autoTrigger}
              disabled={busy || !enabled}
              onCheckedChange={onToggleAuto}
            />
          }
        />
        <p className={styles.note}>仅保存在本机，仅影响 Everon。</p>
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
    </Dialog>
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
    setSettings((prev) => (prev ? { ...prev, busy: true, error: null } : prev));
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
        <FeedbackState tone="loading" title="正在加载本机技能…" />
      )}
      {catalog.error && (
        <ManagementNotice
          tone="danger"
          actions={
            <Button
              type="button"
              variant="outline"
              onClick={() => catalog.reload()}
              disabled={disabled}
            >
              重试
            </Button>
          }
        >
          加载本机技能失败：{catalog.error}
        </ManagementNotice>
      )}
      {!catalog.loading && !catalog.error && !count && (
        <FeedbackState
          tone="empty"
          title={q ? "没有匹配“" + search.trim() + "”的本机技能。" : "本机暂未安装技能。"}
          actions={!!q && (
            <Button type="button" variant="outline" onClick={clear} disabled={disabled}>
              清除搜索
            </Button>
          )}
        />
      )}
      {count > 0 && (
        <ul className={shared.list} aria-label="本机技能列表">
          {rows.map((row) => {
            const locked =
              disabled ||
              catalog.loading ||
              !!catalog.error ||
              !catalog.available;
            const source = row.sources.join(" · ");
            return (
              <li key={`${row.id}:${row.revision}`}>
                <ManagementRow
                  title={row.name}
                  icon={<BookOpen aria-hidden />}
                  description={
                    <>
                      <bdi>{row.description || row.slug}</bdi>
                      <bdi className={styles.source} title={source}>
                        {source}
                      </bdi>
                    </>
                  }
                  badges={
                    catalog.canConfigure && (
                      <ManagementBadge>
                        {!isEnabled(row)
                          ? "已停用"
                          : isAutoTrigger(row)
                            ? "自动"
                            : "仅手动"}
                      </ManagementBadge>
                    )
                  }
                  trigger={{
                    "aria-haspopup": "dialog",
                    disabled: locked,
                    onClick: () => open(row),
                  }}
                  actions={
                    catalog.canConfigure && (
                      <IconButton
                        type="button"
                        aria-label={`设置 ${row.name}`}
                        title="技能设置"
                        aria-haspopup="dialog"
                        disabled={locked}
                        onClick={() => openSettings(row)}
                      >
                        <Settings aria-hidden />
                      </IconButton>
                    )
                  }
                />
              </li>
            );
          })}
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
