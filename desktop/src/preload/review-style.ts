// Static stylesheet for the isolated review document (inline styles only; no scripts or network).
export const reviewCss = `
:root {
  color-scheme: light;
  --bg: #fff; --text: #242528; --text-soft: #45464b; --muted: #6b7078; --line: #e2e3e6;
  --hover: #f3f4f5; --active: #e7e8eb;
  --inset: #f2f3f4; --code-border: #e4e5e8;
  --primary: #242528; --primary-hover: #35373b; --primary-active: #161719; --primary-fg: #fff;
  --danger: #ca3e39; --danger-hover: #bc3732; --danger-active: #ae332e;
  --focus: #3a66d8; --icon: #5b6068; --icon-tint: #f0f1f3;
  --danger-tint: #fcebe9; --service: #2f5fc4; --service-tint: #eaf1fc;
  --list-bg: #f4f4f5; --list-hover: #e9eaec; --list-border: #e0e1e4;
  --danger-fg: #cc3b34; --danger-fg-hover: #b9312b;
}
:root[data-light="false"] {
  color-scheme: dark;
  --bg: #242528; --text: #f2f3f5; --text-soft: #d5d6da; --muted: #a0a5ad; --line: #3a3d42;
  --hover: #313338; --active: #3a3d43;
  --inset: #2c2e32; --code-border: #3a3d42;
  --primary: #f2f3f5; --primary-hover: #e1e3e7; --primary-active: #cfd2d7; --primary-fg: #242528;
  --focus: #8fa8ff; --icon: #b3b8c0; --icon-tint: #303236;
  --danger-tint: #3d2c2c; --service: #9dbdff; --service-tint: #2d3545;
  --list-bg: #2e3034; --list-hover: #383b40; --list-border: #3f4248;
  --danger-fg: #f0847c; --danger-fg-hover: #ff9a92;
}
*, *::before, *::after { box-sizing: border-box }
html, body { background: var(--bg) }
body {
  margin: 0; padding: 22px;
  display: flex; flex-direction: column; gap: 14px;
  height: auto; max-height: 100vh; overflow: hidden;
  color: var(--text); text-align: left;
  font: 14px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}
header { display: flex; align-items: center; gap: 12px; min-width: 0; flex: none }
.review-icon {
  flex: none; display: grid; place-items: center; width: 30px; height: 30px;
  border-radius: 8px; color: var(--icon); background: var(--icon-tint);
}
.review-icon svg { width: 17px; height: 17px; display: block }
.review-icon[data-kind="danger"] { color: var(--danger-fg); background: var(--danger-tint) }
.review-icon[data-kind="service"] { color: var(--service); background: var(--service-tint) }
.review-title { flex: 1; min-width: 0 }
h1 { margin: 0; font-size: 17px; font-weight: 600; line-height: 1.4; letter-spacing: 0;
  white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext;
  max-height: 28vh; overflow: auto }
pre, p { margin: 0 }
.review-text {
  font: inherit; font-size: 14px; line-height: 1.6; color: var(--text-soft); text-align: left;
  white-space: pre-wrap; text-wrap: pretty; overflow-wrap: anywhere; word-break: normal; unicode-bidi: plaintext;
  user-select: text; min-height: 0;
}
body:has(.review-choices) .review-text { flex: none; min-height: 0; max-height: min(150px, 26vh); overflow: auto; overscroll-behavior: contain }
pre.review-text { overflow: auto }
pre.review-text[data-code] {
  font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  background: var(--inset); border: 1px solid var(--code-border); border-radius: 8px; padding: 10px 12px;
}
.review-choices {
  margin: 0; padding: 0; list-style: none; flex: 0 1 auto; min-height: 40px;
  display: flex; flex-direction: column; gap: 6px; overflow: auto; overscroll-behavior: contain;
}
.review-choices li { flex: none }
.review-choices button {
  width: 100%; height: auto; min-height: 34px; padding: 6px 12px; justify-content: flex-start;
  text-align: left; white-space: pre-wrap; overflow-wrap: anywhere; overflow: visible; text-overflow: clip;
  background: var(--list-bg); color: var(--text); border-color: var(--list-border);
}
.review-choices button:hover { background: var(--list-hover) }
.review-choices button:active { background: var(--active) }
footer { display: flex; flex: none; justify-content: flex-end; align-items: center; gap: 8px; margin-top: 4px }
footer button { height: auto; min-height: 32px; white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.35; padding: 6px 14px }
button {
  appearance: none; -webkit-appearance: none;
  display: inline-flex; align-items: center; justify-content: center;
  height: 32px; margin: 0; padding: 0 14px; min-width: 68px;
  font-family: inherit; font-size: 13.5px; font-weight: 500; line-height: 1; letter-spacing: 0;
  border: 1px solid transparent; border-radius: 8px; cursor: pointer;
  background: var(--primary); color: var(--primary-fg);
  max-width: 100%;
  transition: background-color .12s ease, border-color .12s ease, color .12s ease;
}
button:hover { background: var(--primary-hover) }
button:active { background: var(--primary-active) }
button.review-cancel { background: var(--bg); color: var(--text); border-color: var(--line) }
button.review-cancel:hover { background: var(--hover); border-color: var(--muted) }
button.review-cancel:active { background: var(--active) }
button.review-danger { background: var(--danger); color: #fff }
button.review-danger:hover { background: var(--danger-hover) }
button.review-danger:active { background: var(--danger-active) }
footer:has(button:nth-child(3)) button.review-danger { background: transparent; color: var(--danger-fg); border-color: currentColor }
footer:has(button:nth-child(3)) button.review-danger:hover { background: var(--hover) }
button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px }
[tabindex]:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px }
[tabindex]:focus:not(:focus-visible) { outline: none }
/* Service details */
body[data-review="service"] { gap: 13px }
.sc-meta { display: flex; align-items: center; flex-wrap: nowrap; gap: 4px 8px; margin-top: 5px; min-width: 0 }
.sc-name { font-size: 13px; line-height: 1.5; color: var(--muted); min-width: 0;
  max-height: 3em; overflow: auto; overflow-wrap: anywhere; user-select: text }
[data-service-port] { flex: none; font: 500 11.5px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace;
  color: var(--service); background: var(--service-tint); padding: 1px 7px; border-radius: 5px }
.sc-body { display: grid; grid-template-rows: repeat(2, minmax(0, 1fr)); min-height: 0; min-width: 0;
  background: var(--inset); border: 1px solid var(--code-border); border-radius: 10px; padding: 0 12px }
.sc-field { display: flex; flex-direction: column; justify-content: center; min-height: 0; min-width: 0;
  gap: 3px; padding-block: 8px }
.sc-command { border-top: 1px solid var(--code-border) }
.sc-label { flex: none; font-size: 11.5px; line-height: 1.5; color: var(--muted) }
[data-service-cwd], pre[data-service-command] {
  color: var(--text); font: 12px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace;
  white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; min-height: 0; user-select: text;
  unicode-bidi: plaintext; padding: 0; border: none; border-radius: 0; background: transparent;
}
pre[data-service-command] { font-weight: 600 }
.sc-note { margin: 0; font-size: 13px; line-height: 1.6; color: var(--muted); min-height: 0; flex: none; max-height: 26vh;
  overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; unicode-bidi: plaintext; user-select: text }
`

const svgNS = 'http://www.w3.org/2000/svg'

export type ReviewIconKind = 'danger' | 'normal' | 'service'

// Fixed SVG geometry per icon kind; no string from prompt content ever reaches markup.
const iconPaths: Record<ReviewIconKind, string[]> = {
  danger: ['M4 7h16', 'M9 7V4.8c0-.4.4-.8.8-.8h4.4c.4 0 .8.4.8.8V7', 'M6.2 7l.9 12.2c.1.6.6 1.1 1.2 1.1h7.4c.6 0 1.1-.5 1.2-1.1L17.8 7', 'M10 11v5.5', 'M14 11v5.5'],
  normal: ['M12 3.5l7 2.8v5.4c0 4.3-2.9 7.6-7 8.8-4.1-1.2-7-4.5-7-8.8V6.3z'],
  service: ['M4 7h16v10H4z', 'M8 11l-1.5 1.5L8 14', 'M16 11l1.5 1.5L16 14', 'M13 10l-2 5'],
}

export function createIcon(kind: ReviewIconKind): HTMLElement {
  const icon = document.createElement('span')
  icon.className = 'review-icon'
  icon.setAttribute('aria-hidden', 'true')
  icon.dataset.kind = kind
  const svg = document.createElementNS(svgNS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.8')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  for (const d of iconPaths[kind]) {
    const path = document.createElementNS(svgNS, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  icon.append(svg)
  return icon
}

export function applyReviewStyle(light: boolean) {
  document.documentElement.dataset.light = light ? 'true' : 'false'
  const style = document.createElement('style')
  style.textContent = reviewCss
  document.head.append(style)
}

// Fixed labels that warrant the red confirm button; anything else stays neutral.
const dangerousLabels = new Set(['删除', '移除', '移除项目', '确认移除', '确认解绑', '移除配置', '移除未配对密钥', '解绑设备'])
export function isDangerousLabel(label: string): boolean {
  return dangerousLabels.has(label.trim())
}

// Only long, command/log-like details get the inset monospace block.
const commandLog = /(?:^|\n)\s*(?:\$ |npm |npx |pnpm |yarn |node |python3? |git |curl |rm |chmod |chown |sudo |brew |docker |mkdir |cd |echo |sudo)|\b(?:error|warning|failed|stack|at \S+:\d+)\b|[\r\n]+\s*(?:\[?\d{4}-\d{2}-\d{2}T|Traceback|at \S+ \()/i
export function isCommandLog(detail: string): boolean {
  if (detail.length < 80 && detail.split('\n').length < 3) return false
  return commandLog.test(detail)
}

// Labels too long to sit comfortably as a single compact button.
export function isLongLabel(label: string): boolean {
  return label.length > 18 || /[\r\n]/.test(label)
}
