import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TabStrip } from "../../../../../src/renderer/src/workbench/tab-strip";

it("keeps the active tool keyboard accessible and all tabs reorderable in the shared toolbar", () => {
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
      select={noop} close={noop} reorder={noop} create={noop} createPrivate={noop}
      hide={noop} onSplit={noop} dragging={noop} closeOthers={noop}
    />,
  );
  expect(html.match(/data-tool-tab-id=/g)).toHaveLength(4);
  expect(html.match(/draggable="true"/g)).toHaveLength(4);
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
