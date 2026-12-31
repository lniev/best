import { useMemo, useState } from "react";
import { Button } from "@best/ui/button";
import type { ChatLinkResult, CloudAttachment, CloudFile, CloudGeneratedFile } from "@best/contracts";
import { ManagementFilters } from "../management";
import { FileLibraryView } from "../../chat/_components/file-library/index";
import { GeneratedFileDialog, GeneratedFileList } from "../../chat/_components/file-library/generated-files";
import { previewDocument } from "../../chat/_components/file-library/cloud-visualization-document";
import { ContextChips } from "../../chat/_components/cloud-context/chips";
import { ChatAttachments } from "../../chat/_components/message-view";
import { ImageLightbox, ImagePreview } from "../../chat/_components/image-preview";
import { HtmlPreview } from "../../chat/_components/html-preview";
import { FileShortcut, WebLinkLabel } from "../../chat/_components/quick-link";
import css from "./files-preview.module.css";

const modes = [
  { value: "library", label: "文件库" },
  { value: "attachments", label: "附件" },
  { value: "images", label: "图片预览" },
  { value: "generated", label: "生成文件" },
  { value: "links", label: "快捷链接" },
  { value: "html", label: "HTML 预览" },
] as const;
type Mode = typeof modes[number]["value"];

const checklist = `<style>
  body { color-scheme: light dark; color: CanvasText; background: Canvas; padding: 12px; }
  main { max-width: 460px; margin: auto; }
  h2 { margin: 8px 0; font-size: 18px; }
  label, summary { display: block; cursor: pointer; padding-block: 8px; }
  summary { display: list-item; }
  label:has(:checked) { text-decoration: line-through; opacity: .65; }
  progress { width: 100%; height: 12px; }
  progress, .done { display: none; }
  main:not(:has(:checked)) .empty,
  main:has(:checked):has(input:not(:checked)) .remaining,
  main:not(:has(input:not(:checked))) :is(.complete, .done) { display: block; }
</style>
<main>
  <h2>发布前检查</h2>
  <progress class="empty" value="0" max="2"></progress>
  <progress class="remaining" value="1" max="2"></progress>
  <progress class="complete" value="2" max="2"></progress>
  <label><input type="checkbox" checked> 核对应用图标</label>
  <label><input type="checkbox"> 检查窄屏下的文件名</label>
  <strong class="done">两项都已完成</strong>
  <details><summary>如何检查？</summary>切换到 360 px，确认文件名截断时操作按钮仍可见。</details>
</main>`;

// Local copies of the two brand marks from assets/brand. No URL fetch or file read.
const artwork = [
  { name: "应用图标.svg", src: "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <title>EVERON App Icon — Vermilion</title>
  <rect width="1024" height="1024" rx="224" fill="#24211E"/>
  <path d="M330 500A182 182 0 0 1 694 500Z" fill="#C93D32"/>
  <path d="M256 474H742V444L840 500L742 556V526H256Z" fill="#FFFFFF"/>
</svg>`) },
  { name: "独立图形.svg", src: "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 240" width="240" height="240">
  <title>EVERON Horizon Symbol — Vermilion</title>
  <path d="M48 145A68 68 0 0 1 184 145Z" fill="#C93D32"/>
  <path d="M25 140H197V128L226 151L197 174V162H25Z" fill="#24211E"/>
</svg>`) },
];
const contents: CloudAttachment[] = [
  { kind: "text", name: "发布需求.md", text: "# 发布需求\n\n更新品牌图形，确保网页和桌面端的应用图标一致。" },
  { kind: "text", name: "发布记录.md", text: "# 发布记录\n\n已更新应用图标。\n\n- 检查亮色和深色背景\n- 验证文件名在窄屏上的展示" },
  { kind: "text", name: "检查清单.html", text: checklist },
  ...artwork.map(({ name, src }) => ({ name, kind: "image" as const, data: src })),
];
const examples: CloudFile[] = contents.map((item, index) => ({
  id: "89496a2a-a866-4503-a5a6-1a58ee2ca3d" + index, name: item.name, kind: item.kind,
  origin: index === 1 || index === 2 ? "generated" : "uploaded",
  sizeBytes: new TextEncoder().encode(item.kind === "text" ? item.text : decodeURIComponent(item.data.split(",")[1])).length,
  createdAt: "2026-12-25T01:30:00.000Z", lastUsedAt: "2026-12-26T01:30:00.000Z",
}));
const generated: CloudGeneratedFile[] = examples
  .filter(file => file.origin === "generated")
  .map(({ id, name, sizeBytes }) => ({ id, name, sizeBytes, kind: "text" }));
const read = (file: Pick<CloudFile, "id">) => contents[examples.findIndex(item => item.id === file.id)];
const links: ChatLinkResult[] = [
  { kind: "image", path: "assets/应用图标.svg", thumbnail: artwork[0].src },
  { kind: "document", path: "docs/发布记录.md", bytes: examples[1].sizeBytes },
  { kind: "code", path: "src/release.ts", line: 18, column: 4 },
  { kind: "folder", path: "assets/brand" },
  { kind: "app", path: "Everon.app" },
];

function HtmlSample() {
  const source = useMemo(() => typeof document === "undefined" ? undefined : previewDocument(checklist), []);
  return source && <HtmlPreview name="检查清单.html" density="inherit" source={{ kind: "document", srcDoc: source }} />;
}

export default function FilesPreview() {
  const [mode, select] = useState<Mode>("library");
  const [draft, edit] = useState<CloudAttachment[]>([contents[0], contents[3]]);
  const [preview, open] = useState<CloudFile>();
  const [message, notify] = useState("");
  function attach(items: CloudAttachment[]) {
    const added = items.filter(item => !draft.includes(item));
    if (added.length) edit([...draft, ...added]);
    notify(added.length ? "已加入示例草稿 " + added.length + " 个文件" : "文件已在示例草稿中");
  }
  function shortcut(link: ChatLinkResult) {
    switch (link.kind) {
      case "image": open(examples[3]); break;
      case "document": open(examples[1]); break;
      case "code": notify("定位到 src/release.ts 第 18 行，第 4 列"); break;
      case "folder": notify("assets/brand 中有应用图标和独立图形"); break;
      case "app": notify("真实项目会先请求启动授权。示例不会启动应用。"); break;
    }
  }
  return (
    <div className={css.root} data-files-preview="">
      <header className={css.head}>
        <ManagementFilters label="文件展示方式" options={modes} value={mode}
          onChange={value => { notify(""); select(value); }} />
      </header>
      {mode === "library" ? (
        <div className={css.library}>
          <FileLibraryView files={examples} read={read} onAttach={attach} />
        </div>
      ) : (
        <div className={css.body}>
          {mode === "attachments" && <>
            <h3>已发送的附件</h3>
            <ChatAttachments items={[examples[0], examples[3]].map(file => ({
              name: file.name, onOpen: () => open(file),
            }))} />
            <p>历史消息中仅保留名称的附件</p>
            <ChatAttachments items={[{ name: "旧版需求.md" }]} />
          </>}
          {mode === "images" && (
            <div className={css.gallery}>
              {artwork.map((image, index) => (
                <figure key={image.name}>
                  <ImagePreview {...image} group={artwork} index={index} />
                  <figcaption>{image.name}</figcaption>
                </figure>
              ))}
            </div>
          )}
          {mode === "generated" && <>
            <h3>本轮生成</h3>
            <GeneratedFileList files={generated}
              onPreview={file => open(examples.find(item => item.id === file.id))}
              onAdd={file => attach([read(file)])}
              onDownload={file => notify("示例不会下载 " + file.name)} />
          </>}
          {mode === "links" && <>
            <p>请核对 <FileShortcut href={links[1].path} info={links[1]} onOpen={() => shortcut(links[1])} /> 中的发布内容。</p>
            <div className={css.shortcuts}>
              {links.map(info => (
                <FileShortcut key={info.path} href={info.path} info={info} standalone onOpen={() => shortcut(info)} />
              ))}
              <Button type="button" variant="link" data-chat-link="web"
                onClick={() => notify("这是本地开发页示例，未访问网络。")}>
                <WebLinkLabel address="http://localhost:4311">开发页面</WebLinkLabel>
              </Button>
            </div>
          </>}
          {mode === "html" && <HtmlSample />}
        </div>
      )}
      <footer className={css.draft}>
        <h3>示例草稿</h3>
        {draft.length ? <ContextChips items={draft} projectId="sample" disabled={false}
          remove={index => { edit(draft.filter((_, i) => i !== index)); notify(""); }} /> :
          <span>从文件库或生成文件中添加附件</span>}
        {message && <span role="status">{message}</span>}
      </footer>
      {preview?.kind === "image" ? (
        <ImageLightbox name={preview.name} src={artwork.find(item => item.name === preview.name)?.src}
          onClose={() => open(undefined)} />
      ) : preview && (
        <GeneratedFileDialog file={{ id: preview.id, name: preview.name, kind: "text", sizeBytes: preview.sizeBytes }}
          attachment={read(preview)} loading={false} failed={false} onRetry={() => open(preview)} onClose={() => open(undefined)} />
      )}
    </div>
  );
}
