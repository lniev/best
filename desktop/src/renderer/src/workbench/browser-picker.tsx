import { useEffect, useState } from "react";
import { Check, Compass, ExternalLink, Globe, Square } from "lucide-react";
import type { LocalAgentBridge, SidebarBrowserState } from "@best/desktop-sdk";
import type { ExternalBrowserId } from "@best/contracts";
import { Button } from "@best/ui/button";
import styles from "./sidebar-browser.module.css";

type Choices = NonNullable<SidebarBrowserState["browserChoices"]>;

export function BrowserPicker({ bridge, pageId, url, close }: {
  bridge: Pick<LocalAgentBridge, "browser">;
  pageId: string;
  url: string;
  close(): void;
}) {
  const [choices, setChoices] = useState<Choices>();
  const [remember, setRemember] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void bridge.browser({ op: "browserChoices", pageId }).then(
      (state) => {
        if (!active) return;
        if (state.url !== url || !state.browserChoices) {
          setError("页面已变化，请重新打开菜单。");
          return;
        }
        setChoices(state.browserChoices);
      },
      () => { if (active) setError("暂时无法读取可用浏览器，请重新打开菜单。"); },
    );
    return () => { active = false; };
  }, [bridge, pageId, url]);

  async function select(browser?: ExternalBrowserId) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      if (browser) {
        await bridge.browser({ op: "openInBrowser", browser, pageId, expectedUrl: url, remember });
        close();
      } else {
        const state = await bridge.browser({ op: "forgetBrowser", pageId, expectedUrl: url });
        setChoices(state.browserChoices);
        setRemember(false);
      }
    } catch {
      setError("未能完成操作，请核对当前网址和浏览器安装状态。");
    } finally {
      setPending(false);
    }
  }

  if (!choices) return <p className={styles.menuEmpty} role="status">{error || "正在检查本机浏览器…"}</p>;
  const rows = [...choices.available].sort((a, b) =>
    Number(b.id === choices.preferred) - Number(a.id === choices.preferred));
  return (
    <>
      <div className={styles.browserSite}>
        <bdi>{choices.origin}</bdi>
        <span>在所选浏览器中使用已有登录状态。</span>
      </div>
      {rows.map(({ id, name }) => {
        const Icon = id === "default" ? Compass : Globe;
        return (
          <Button variant="ghost" key={id} type="button" role="menuitem" disabled={pending}
            className={styles.menuItem} onClick={() => void select(id)}>
            <Icon aria-hidden size={15} className={styles.menuIcon} />
            <span className={styles.menuLabel}>{name}</span>
            {id === choices.preferred && <span className={styles.menuKey}>本站首选</span>}
            <ExternalLink aria-hidden size={12} className={styles.menuChevron} />
          </Button>
        );
      })}
      <div className={styles.menuSep} role="separator" />
      <Button variant="ghost" type="button" role="menuitemcheckbox" aria-checked={remember}
        disabled={pending} className={styles.menuItem} onClick={() => setRemember(!remember)}>
        {remember ? <Check size={15} aria-hidden /> : <Square size={15} aria-hidden />}
        记住此网站的选择
      </Button>
      {choices.preferred && (
        <Button variant="ghost" type="button" role="menuitem" disabled={pending}
          className={styles.menuItem} onClick={() => void select()}>清除此网站的偏好</Button>
      )}
      {error && <p role="alert" className={styles.menuError}>{error}</p>}
    </>
  );
}
