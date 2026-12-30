import {
  ArrowLeft,
  Bot,
  Check,
  Globe,
  type LucideIcon,
  MonitorCog,
  SlidersHorizontal,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Appearance } from "../../_hooks/use-appearance";
import styles from "./settings.module.css";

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
  );
}

type LayoutProps = {
  children: ReactNode;
  section: SettingsSection;
  select(section: SettingsSection): void;
  back(): void;
  manager: ReactNode;
  browserSettings?: ReactNode;
  computerSettings?: ReactNode;
};

export function SettingsLayout({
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
          children
        )}
      </div>
    </section>
  );
}
