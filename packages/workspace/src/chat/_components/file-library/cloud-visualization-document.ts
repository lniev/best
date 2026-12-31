import { cloudGeneratedFileSchema, type CloudGeneratedFile } from "@best/contracts";
import { matchesFile } from "./api";

export function previewSource(file: CloudGeneratedFile, attachment: unknown) {
  if (
    !cloudGeneratedFileSchema.safeParse(file).success ||
    !/\.html$/i.test(file.name) ||
    !matchesFile(file, attachment) ||
    attachment.kind !== "text" ||
    new TextEncoder().encode(attachment.text).byteLength !== file.sizeBytes
  ) return;
  return attachment.text;
}

// Keep the embedding policy outside the model's document. In particular a
// child's own navigation is subject to the outer frame-src, even if it tries
// to replace its entire document. Neither frame gets scripts or same-origin.
const guard = `<meta charset="utf-8"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
<meta http-equiv="x-dns-prefetch-control" content="off">`;

export function previewDocument(html: string) {
  // A detached template is inert. Strip navigation and resource hints before
  // parsing the content in its own iframe. CSP and sandbox are enforced even
  // if a browser interprets malformed markup differently on the second pass.
  const isolated = document.implementation.createHTMLDocument();
  const template = isolated.createElement("template");
  template.innerHTML = html;
  const content = template.content;
  for (const node of content.querySelectorAll(
    "script,base,meta,link,iframe,frame,object,embed,template,portal,fencedframe,video,audio,source,track,foreignObject",
  )) node.remove();
  for (const node of content.querySelectorAll("*")) {
    for (const attr of Array.from(node.attributes)) {
      const name = attr.localName.toLowerCase();
      if (name === "href" && attr.value.startsWith("#")) continue;
      if (name === "src" && node.localName === "img" && /^data:image\/(png|jpeg|gif|webp);base64,/i.test(attr.value)) continue;
      if (name.startsWith("on") ||
        /^(?:src|srcdoc|srcset|href|action|formaction|ping|download|poster|background|autofocus|attributionsrc)$/.test(name))
        node.removeAttributeNode(attr);
    }
  }
  return isolatedDocument(template.innerHTML);
}

export function isolatedDocument(content: string) {
  const body = guard + `<style>:root{color-scheme:light dark;font:14px/1.5 system-ui}
    body{overflow-wrap:anywhere}img,svg{max-width:100%}</style>` + content;
  const escaped = body.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  return guard + `<style>:root{color-scheme:light dark}body{margin:0}iframe{width:100%;height:100vh;display:block;border:0}</style>
    <iframe title="HTML 静态内容" sandbox="" referrerpolicy="no-referrer" srcdoc="${escaped}"></iframe>`;
}
