import {
  ArrowLeft,
  Bot,
  Check,
  Globe,
  type LucideIcon,
  MonitorCog,
  Palette,
  SlidersHorizontal,
  UserRound,
} from "lucide-react";
import { lazy, Suspense, type ReactNode } from "react";
import type { Appearance } from "../../_hooks/use-appearance";
import { Button } from "@best/ui/button";
import { ManagementHeader, ManagementNotice, ManagementPage, ManagementRow } from "../management";
import styles from "./settings.module.css";

const DesignPreview = lazy(() => import("./design-preview"));
const designSection = { id: "design", label: "设计规范", icon: Palette } as const;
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
  | (typeof designSection)["id"]
  | (typeof browserSection)["id"]
  | (typeof computerSection)["id"];

const themes = [
  { id: "light", name: "浅色" },
  { id: "dark", name: "深色" },
  { id: "system", name: "跟随系统" },
] as const;

export function AppearanceSettings({
  appearance,
  setAppearance,
}: {
  appearance: Appearance;
  setAppearance(next: Appearance): void;
}) {
  return (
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
              {(id === "system" ? [true, false] : [id === "light"]).map(isLight => (
                <span key={String(isLight)} className={styles.mini} data-light={isLight}>
                  <span className={styles.sidebar} />
                  <span className={styles.lines}>
                    <i />
                    <i />
                    <i />
                    <i />
                  </span>
                </span>
              ))}
              <span className={styles.check}>
                <Check size={12} strokeWidth={2.6} />
              </span>
            </span>
            {name}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

// Both hosts keep the same sections. Optional controls stay with the owner of
// their data, so opening settings in the signed-out shell does not query Cloud.
export function GeneralSettings({
  appearance, setAppearance, username, accountAction, accountError, children,
}: {
  appearance: Appearance;
  setAppearance(next: Appearance): void;
  username?: string;
  accountAction: ReactNode;
  accountError?: string;
  children?: ReactNode;
}) {
  return (
    <ManagementPage aria-label="通用设置">
      <ManagementHeader title="通用" />
      <AppearanceSettings appearance={appearance} setAppearance={setAppearance} />
      {children}
      <section className={styles.account} aria-label="账号">
        <h2>账号</h2>
        <ManagementRow
          title={username ?? "未登录"}
          description={username ? "当前登录账号" : "登录后可使用 Everon Cloud 和云端服务。"}
          icon={username ? (
            <span aria-hidden className={styles.avatar}>{Array.from(username)[0]}</span>
          ) : <UserRound aria-hidden />}
          actions={accountAction}
        />
        {accountError && <ManagementNotice tone="danger">{accountError}</ManagementNotice>}
      </section>
    </ManagementPage>
  );
}

type LayoutProps = {
  light: boolean;
  children: ReactNode;
  section: SettingsSection;
  select(section: SettingsSection): void;
  back(): void;
  manager: ReactNode;
  browserSettings?: ReactNode;
  computerSettings?: ReactNode;
};

export function SettingsLayout({
  light,
  section,
  select,
  back,
  manager,
  browserSettings,
  computerSettings,
  children,
}: LayoutProps) {
  const items: { id: SettingsSection; label: string; icon: LucideIcon }[] = [
    ...sections,
    ...(browserSettings ? [browserSection] : []),
    ...(computerSettings ? [computerSection] : []),
    designSection,
  ];
  return (
    <section className={styles.page} aria-label="设置">
      <div className={styles.rail}>
        <Button type="button" variant="ghost" className={styles.back} onClick={back}>
          <ArrowLeft size={16} aria-hidden />
          返回会话
        </Button>
        <h2>设置</h2>
        <nav aria-label="设置分类">
          {items.map(({ id, label, icon: Icon }) => (
            <Button
              type="button"
              variant="ghost"
              key={id}
              aria-current={section === id ? "page" : undefined}
              onClick={() => select(id)}
            >
              <Icon size={17} aria-hidden />
              {label}
            </Button>
          ))}
        </nav>
      </div>
      <div className={styles.body}>
        {section === "design" ? (
          <Suspense fallback={<ManagementNotice tone="progress">正在打开设计规范…</ManagementNotice>}>
            <DesignPreview light={light} />
          </Suspense>
        ) : section === "agents" ? (
          manager
        ) : section === "browser" && browserSettings ? (
          browserSettings
        ) : section === "computer" && computerSettings ? (
          computerSettings
        ) : (
          children
        )}
      </div>
    </section>
  );
}
