/// <reference types="vite/client" />
import styles from './review.css?inline'

// The isolated review document never loads a stylesheet or runs page scripts.
export const reviewCss = styles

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
  const root = document.documentElement
  root.dataset.light = light ? 'true' : 'false'
  // Main measures the contents, then shrinks the window to fit. A height
  // media query would switch density again after that second layout.
  root.dataset.reviewSize = innerHeight < 190 ? 'tiny' : innerHeight < 260 ? 'short' : 'regular'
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
