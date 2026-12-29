import {
  ArrowLeft,
  Bot,
  Check,
  Globe,
  type LucideIcon,
  LogOut,
  MonitorCog,
  SlidersHorizontal,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import type { AvailableModel } from "@best/contracts";
import { usePredictionSettings } from "../../chat/_hooks/use-prompt-suggestion";
import {
  defaultPredictor,
  predictionModelId,
  saveSettings,
  type PredictionSettings,
} from "../../chat/_lib/prompt-suggestions";
import type { useWorkspace } from "../../_hooks/use-workspace";
import styles from "./settings.module.css";
import { ResourceFolder } from './resource-folder';

const sections = [
  { id: "general", label: "通用", icon: SlidersHorizontal },
  { id: "agents", label: "Agent 管理", icon: Bot },
] as const;
const browserSection = { id: "browser", label: "浏览器", icon: Globe } as const;
const computerSection = {
  id: "computer",
  label: "电脑操作",
  icon: MonitorCog,
} as const;
export type SettingsSection =
  | (typeof sections)[number]["id"]
  | (typeof browserSection)["id"]
  | (typeof computerSection)["id"];

type SuggestionProps = {
  userId: string;
  models?: AvailableModel[];
  desktop: boolean;
};
type GeneralProps = SuggestionProps &
  Pick<
    ReturnType<typeof useWorkspace>,
    "username" | "appearance" | "setAppearance" | "logoutStatus" | "onLogout"
  >;
type Props = GeneralProps & {
  section: SettingsSection;
  select(section: SettingsSection): void;
  back(): void;
  manager: ReactNode;
  browserSettings?: ReactNode;
  computerSettings?: ReactNode;
};

const themes = [
  { id: "light", name: "浅色" },
  { id: "dark", name: "深色" },
  { id: "system", name: "跟随系统" },
] as const;

function SuggestionSettings({ userId, models, desktop }: SuggestionProps) {
  const value = usePredictionSettings(userId);
  const selected = predictionModelId(value.model, models) ?? value.model;
  const [failed, fail] = useState(false);
  function update(next: Partial<PredictionSettings>) {
    fail(!saveSettings(userId, { ...value, ...next }));
  }
  return (
    <section className={styles.suggestions} aria-label="智能输入建议">
      <label className={styles.suggestionRow}>
        <h2>智能输入建议</h2>
        <input
          type="checkbox"
          role="switch"
          checked={value.enabled}
          onChange={(e) => update({ enabled: e.target.checked })}
        />
      </label>
      <p>
        回复完成后预测下一条消息。按 <kbd>Tab</kbd> 采纳，按 <kbd>Esc</kbd>{" "}
        忽略。每条建议会额外使用模型额度。
      </p>
      {value.enabled && (
        <>
          <label className={styles.suggestionRow}>
            预测模型
            <select
              value={selected}
              onChange={(e) => update({ model: e.target.value })}
            >
              <option value="native">跟随当前会话</option>
              {selected !== "native" &&
                !models?.some((m) => m.id === selected) && (
                  <option disabled value={selected}>
                    {selected === defaultPredictor
                      ? models
                        ? "DeepSeek Flash（不可用）"
                        : "DeepSeek Flash"
                      : models
                        ? "所选模型不可用"
                        : "正在读取模型…"}
                  </option>
                )}
              {models?.map((m) => (
                <option key={m.id} value={m.id}>
                  Best Cloud · {m.name}
                  {m.isPredictionDefault ? "（默认）" : ""}
                </option>
              ))}
            </select>
          </label>
          {desktop && value.model !== "native" && (
            <label className={styles.suggestionRow}>
              优先使用 Codex 和 Claude Code 的原生建议
              <input
                type="checkbox"
                role="switch"
                checked={value.preferNative}
                onChange={(e) => update({ preferNative: e.target.checked })}
              />
            </label>
          )}
          <p>
            {desktop
              ? value.model === "native"
                ? "Codex 和 Claude Code 使用原生建议。要为 Kimi 等其他 Agent 开启建议，请选择云端模型。这会将最近一轮问答文字发送给该模型。"
                : "使用云端预测时，最近一轮问答文字会经 Best Cloud 发送给所选模型。不附带原始附件和工具日志。"
              : "仅使用最近一轮问答文字，不在临时聊天中生成。"}
          </p>
        </>
      )}
      {failed && <p role="alert">无法保存偏好，请检查本地存储。</p>}
    </section>
  );
}

function General({
  userId,
  models,
  desktop,
  username,
  appearance,
  setAppearance,
  logoutStatus,
  onLogout,
}: GeneralProps) {
  return (
    <section className={styles.general} aria-label="通用设置">
      <div className={styles.content}>
        <h1>通用</h1>
        <fieldset className={styles.appearance}>
          <legend>外观</legend>
          <div className={styles.themes}>
            {themes.map(({ id, name }) => (
              <label key={id}>
                <input
                  type="radio"
                  name="appearance"
                  checked={appearance === id}
                  value={id}
                  onChange={() => setAppearance(id)}
                />
                <span aria-hidden className={styles.sample} data-theme={id}>
                  <span className={styles.mini}>
                    <span className={styles.sidebar} />
                    <span className={styles.lines}>
                      <i />
                      <i />
                      <i />
                      <i />
                    </span>
                  </span>
                  <span className={styles.check}>
                    <Check size={12} strokeWidth={2.6} />
                  </span>
                </span>
                {name}
              </label>
            ))}
          </div>
        </fieldset>
        {desktop && <ResourceFolder key={userId} userId={userId} />}
        <SuggestionSettings userId={userId} models={models} desktop={desktop} />
        <section className={styles.account}>
          <h2>账号</h2>
          <div className={styles.profile}>
            <bdi aria-hidden className={styles.avatar}>
              {Array.from(username)[0]}
            </bdi>
            <div>
              <bdi title={username}>{username}</bdi>
              <p>当前登录账号</p>
            </div>
            <button
              type="button"
              disabled={logoutStatus === "pending"}
              onClick={onLogout}
            >
              <LogOut size={15} aria-hidden />
              {logoutStatus === "pending" ? "正在退出…" : "退出登录"}
            </button>
          </div>
          {logoutStatus === "failed" && <p role="alert">退出失败，请重试。</p>}
        </section>
      </div>
    </section>
  );
}

export function Settings({
  section,
  select,
  back,
  manager,
  browserSettings,
  computerSettings,
  ...general
}: Props) {
  const items: { id: SettingsSection; label: string; icon: LucideIcon }[] = [
    ...sections,
    ...(browserSettings ? [browserSection] : []),
    ...(computerSettings ? [computerSection] : []),
  ];
  return (
    <section className={styles.page} aria-label="设置">
      <div className={styles.rail}>
        <button type="button" className={styles.back} onClick={back}>
          <ArrowLeft size={16} aria-hidden />
          返回会话
        </button>
        <h2>设置</h2>
        <nav aria-label="设置分类">
          {items.map(({ id, label, icon: Icon }) => (
            <button
              type="button"
              key={id}
              aria-current={section === id ? "page" : undefined}
              onClick={() => select(id)}
            >
              <Icon size={17} aria-hidden />
              {label}
            </button>
          ))}
        </nav>
      </div>
      <div className={styles.body}>
        {section === "agents" ? (
          manager
        ) : section === "browser" && browserSettings ? (
          browserSettings
        ) : section === "computer" && computerSettings ? (
          computerSettings
        ) : (
          <General {...general} />
        )}
      </div>
    </section>
  );
}
