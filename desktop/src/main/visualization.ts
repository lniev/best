import { visualizationOrigin } from '../shared/visualizations'

export function previewTarget(url: URL) {
  if (url.origin !== visualizationOrigin || url.username || url.password || url.hash || url.search) return
  const route = /^\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/(0|[1-9]\d{0,3})$/.exec(url.pathname)
  if (route) return { taskId: route[1], index: Number(route[2]) }
}

// Formats emitted as HTML fragments rely on the host for base controls.
const styles = `
  :root { color-scheme: light dark; font: 14px/1.5 system-ui, sans-serif }
  body { margin: 0; display: flow-root; overflow-wrap: anywhere }
  * { box-sizing: border-box }
  img, svg, canvas { max-width: 100% }
  .viz-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 12px }
  .text-muted { opacity: .65 }
  .viz-dotted-background { background: radial-gradient(circle, #8883 1px, transparent 1px) 0 0 / 16px 16px }
  .btn { background: transparent; color: inherit; border-radius: 20px; border: 1px solid #8884; padding: 4px 9px; cursor: pointer; font: inherit }
  .btn:hover { background: #8882 }
  .btn[aria-pressed=true], .btn.active { background: #087bf1; border-color: transparent; color: white }
  .form-check { display: inline-flex; align-items: center; gap: 5px; cursor: pointer }
  .form-switch input { margin: 0; accent-color: #087bf1 }
  .unavailable { margin: 0; opacity: .65; font-size: 13px }
`

export async function servePreview(
  request: Request,
  parentOrigin: string,
  load: (taskId: string, index: number) => Promise<string>,
) {
  const target = previewTarget(new URL(request.url))
  if (!target || request.method !== 'GET') return Response.error()
  let html: string
  try {
    html = await load(target.taskId, target.index)
  } catch {
    html = '<p class="unavailable">预览不可用，请检查原文件和项目授权。</p>'
  }
  // A sandboxed frame has an opaque origin. It has no preload, navigation,
  // storage or network access. Only its own inline JS and CSS can run.
  const policy = [
    'sandbox allow-scripts', "default-src 'none'", "base-uri 'none'", "form-action 'none'",
    "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", 'img-src data: blob:',
    'font-src data:', "worker-src 'none'", 'frame-ancestors ' + parentOrigin,
  ].join('; ')
  const resize = `<script>
    addEventListener('DOMContentLoaded', () => {
      const measure = () => parent.postMessage({
        type: 'best-preview-height', height: Math.ceil(document.body.getBoundingClientRect().height)
      }, ${JSON.stringify(parentOrigin)})
      new ResizeObserver(measure).observe(document.body)
      measure()
    })
  </script>`
  return new Response('<!DOCTYPE html><meta charset="utf-8"><style>' + styles + '</style>' + resize + html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': policy,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-DNS-Prefetch-Control': 'off',
    },
  })
}
