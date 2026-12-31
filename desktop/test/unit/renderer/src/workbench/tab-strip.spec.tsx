import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TabStrip } from "../../../../../src/renderer/src/workbench/tab-strip";
import styles from "../../../../../src/renderer/src/workbench/workbench.module.css";

it.each([
  { mode: "split", label: "展开面板" },
  { mode: "expanded", label: "恢复面板" },
  { mode: "single-column", label: undefined },
])("keeps the panel action next to collapse in $mode layout", ({ mode, label }) => {
  const noop = vi.fn();
  const html = renderToStaticMarkup(
    <TabStrip
      tabs={[{ id: "page", kind: "browser" }]}
      activeId="page" enabled dirty={() => false}
      full={mode !== "split"} maximized={mode === "expanded"}
      zoom={mode === "single-column" ? undefined : noop}
      select={noop} close={noop} detach={noop} reorder={noop} create={noop} createPrivate={noop}
      hide={noop} onSplit={noop} dragging={noop} closeOthers={noop}
    />,
  );
  const buttons = html.match(/<button\b[^>]*>/g) ?? [];
  expect(buttons.at(-1)).toContain('aria-label="收起工具区"');
  const toggles = buttons.filter(button => /aria-label="(展开|恢复)面板"/.test(button));
  if (label) {
    expect(toggles).toEqual([buttons.at(-2)]);
    expect(toggles[0]).toContain(`aria-label="${label}"`);
    expect(toggles[0]).toContain(`aria-pressed="${mode === "expanded"}"`);
    expect(toggles[0]).not.toContain(styles.wideAction);
  } else {
    expect(toggles).toHaveLength(0);
  }
});

it("marks only browser drag sources and keeps the existing tool tabs reorderable", () => {
  const noop = vi.fn();
  const html = renderToStaticMarkup(
    <TabStrip
      tabs={[
        { id: "launcher", kind: "home" },
        { id: "page", kind: "browser", title: "Website" },
        { id: "file", kind: "files", projectId: "workspace" },
        { id: "private", kind: "browser", privateMode: true },
      ]}
      activeId="page" enabled dirty={() => false} full={false} maximized={false}
      select={noop} close={noop} detach={noop} reorder={noop} create={noop} createPrivate={noop}
      hide={noop} onSplit={noop} dragging={noop} closeOthers={noop}
    />,
  );
  expect(html.match(/data-browser-tab-id="[^"]+"/g)).toEqual([
    'data-browser-tab-id="page"', 'data-browser-tab-id="private"',
  ]);
  expect(html.match(/data-tool-tab-id=/g)).toHaveLength(4);
  expect(html.match(/draggable="true"/g)).toHaveLength(2);
  expect(html.match(/draggable="false"/g)).toHaveLength(2);
  const tabs = html.match(/<button\b[^>]*role="tab"[^>]*>/g) ?? [];
  expect(tabs).toHaveLength(4);
  expect(tabs.filter((item) => /tabindex="0"/i.test(item))).toEqual([tabs[1]]);
  expect(tabs[1]).toContain('aria-selected="true"');
  expect(html).toContain('aria-label="更多工具操作"');
  expect(html).toContain('aria-label="分屏"');
  expect(html).not.toContain("左右分屏");
  expect(html).toContain("无痕浏览");
  expect(noop).not.toHaveBeenCalled();
});
