import { createHash } from 'node:crypto'
import { request } from 'node:https'
import type { IncomingHttpHeaders } from 'node:http'
import { localOrigin } from '../config'

export type DocumentResult =
  | { status: 'ok', bytes: Uint8Array<ArrayBuffer>, policy: string }
  | { status: 'blocked' | 'denied' | 'unsupported' | 'failed' }

const policy = [
  "sandbox allow-scripts", "default-src 'none'", "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'", 'img-src data:', "base-uri 'none'", "form-action 'none'",
  "frame-ancestors 'none'", "worker-src 'none'", "object-src 'none'",
].join('; ')

export function verifyDocument(
  status: number | undefined, headers: IncomingHttpHeaders, bytes: Buffer, digest: string,
): DocumentResult {
  if (status !== undefined && status >= 300 && status < 400 || headers.location || headers.refresh ||
    headers['content-disposition']) return { status: 'blocked' }
  if (status !== 200) return { status: 'failed' }
  const csp = String(headers['content-security-policy'] ?? '')
  const frames = /(?:^|[;,])\s*frame-ancestors\s+([^;,]+)/i.exec(csp)
  if (/^(?:deny|sameorigin)$/i.test(String(headers['x-frame-options'] ?? '')) ||
    frames && /^'(?:none|self)'$/i.test(frames[1].trim())) return { status: 'denied' }
  // A page that only allows the Web deployment does not authorize this host.
  if (frames && csp !== 'frame-ancestors ' + localOrigin || headers['x-frame-options'])
    return { status: 'unsupported' }
  if (!/^text\/html(?:\s*;\s*charset="?utf-8"?)?$/i.test(headers['content-type'] ?? '') ||
    (headers['content-encoding'] && headers['content-encoding'] !== 'identity') ||
    createHash('sha256').update(bytes).digest('hex') !== digest) return { status: 'blocked' }
  return { status: 'ok', bytes: new Uint8Array(bytes), policy: csp ? policy + ', ' + csp : policy }
}

// One credential-free request to a checked IP. Keep the original Host/SNI and
// normal certificate verification. Neither the OS proxy nor redirects participate.
export function fetchDocument(url: string, address: string, digest: string, signal: AbortSignal) {
  const { hostname, pathname } = new URL(url)
  return new Promise<DocumentResult>(resolve => {
    const fail = () => resolve({ status: 'blocked' })
    const req = request({
      hostname: address, servername: hostname, path: pathname, method: 'GET', agent: false,
      rejectUnauthorized: true, signal,
      headers: { Host: hostname, Accept: 'text/html', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store' },
    }, response => {
      const chunks: Buffer[] = []
      let size = 0
      response.on('error', fail)
      response.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 2 * 1024 * 1024) {
          fail()
          response.destroy()
        } else chunks.push(chunk)
      })
      response.on('end', () => {
        if (!response.complete || signal.aborted) return fail()
        resolve(verifyDocument(response.statusCode, response.headers, Buffer.concat(chunks), digest))
      })
      if (response.statusCode !== 200 || response.headers.location || response.headers.refresh ||
        response.headers['content-disposition']) {
        resolve(verifyDocument(response.statusCode, response.headers, Buffer.alloc(0), digest))
        response.destroy()
      }
    })
    req.on('error', fail)
    req.end()
  })
}
