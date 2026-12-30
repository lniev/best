import { request } from 'node:https'
import { loginResponseSchema, successResponseSchema } from '@best/contracts'
import { LOCAL_PROFILE_ID } from '../../shared/local-profile'
import { check, token, uuid } from '../device/channel'
import type { Deployment } from './deployment'
import { identity, type Settings } from './vault'

export type Login = Readonly<{
  accessToken: string
  userId: number
  username: string
  sessionId: string
  expiresAt: number
}>

// The JWT is taken only from a successful fixed-origin login/refresh response.
// Decoding is for matching the window with D1's verified challenge, never proof.
export function readLogin(value: unknown): Login {
  const { accessToken, user } = successResponseSchema(loginResponseSchema).parse(value).data
  const parts = accessToken.split('.')
  check(parts.length === 3 && parts.every(part => /^[a-zA-Z0-9_-]+$/.test(part)))
  const { sid, sub, exp } = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  check(user.id > 0 && user.id !== LOCAL_PROFILE_ID && sub === String(user.id) && uuid(sid) && Number.isSafeInteger(exp) &&
    exp * 1000 > Date.now() && exp * 1000 <= Date.now() + 960_000)
  return Object.freeze({ userId: user.id, username: user.username, accessToken, sessionId: sid, expiresAt: exp * 1000 })
}

type Post = (api: string, access: string, data: object, signal: AbortSignal) => Promise<unknown>

// Dedicated HTTPS connection. No shared cookies, proxy agent, redirects or retries.
export const post: Post = (api, access, data, signal) => new Promise((resolve, reject) => {
  const fail = () => reject(new Error('unavailable'))
  const req = request(api + '/api/agent/mcp/device-session', {
    method: 'POST', signal, agent: false, rejectUnauthorized: true,
    headers: {
      Origin: api, Authorization: 'Bearer ' + access,
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    },
  }, response => {
    response.on('error', fail)
    if (response.statusCode !== 200 || !/^application\/json(;|$)/i.test(response.headers['content-type'] ?? '')) {
      response.destroy()
      return fail()
    }
    const chunks: Buffer[] = []
    let length = 0
    response.on('data', (chunk: Buffer) => {
      length += chunk.length
      if (length > 8192) {
        response.destroy()
        fail()
      } else chunks.push(chunk)
    })
    response.on('end', () => {
      try {
        const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        check(response.complete && envelope.code === 0)
        resolve(envelope.data)
      } catch { fail() }
    })
  })
  req.on('error', fail)
  req.end(JSON.stringify(data))
})

export async function exchange(
  config: Deployment, login: Login, settings: Settings, action: 'pair' | 'connect' | 'revoke',
  current: () => boolean, parent: AbortSignal, send: Post = post,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)])
  const { userId, sessionId, accessToken } = login
  const { deviceId } = settings
  const key = identity(settings)
  const { publicKey } = key
  const valid = () => !signal.aborted && current() && Date.now() < login.expiresAt
  check(valid() && (action === 'pair' ? deviceId === null : uuid(deviceId)) &&
    settings.revoking === (action === 'revoke'))
  const challenge = await send(config.api, accessToken, { kind: 'challenge', action, deviceId, publicKey }, signal)
  check(valid() && challenge && typeof challenge === 'object' && Object.keys(challenge).length === 5 &&
    'kind' in challenge && challenge.kind === 'challenge' &&
    'userId' in challenge && challenge.userId === userId &&
    'sessionId' in challenge && challenge.sessionId === sessionId &&
    'nonce' in challenge && token(challenge.nonce) &&
    'expiresAt' in challenge && typeof challenge.expiresAt === 'number' &&
    Number.isSafeInteger(challenge.expiresAt) && challenge.expiresAt > Date.now() && challenge.expiresAt <= Date.now() + 32_000)
  const { nonce, expiresAt } = challenge
  const bytes = Buffer.from(JSON.stringify([
    'best-device-session/1', config.endpoint, action, deviceId, publicKey, userId, sessionId, nonce, expiresAt,
  ]))
  const signature = key.sign(bytes).toString('base64')
  check(valid() && expiresAt > Date.now())
  const result = await send(config.api, accessToken, { kind: 'confirm', nonce, signature }, signal)
  check(valid() && expiresAt > Date.now() && result && typeof result === 'object' && 'kind' in result)
  if (action === 'revoke') {
    check(result.kind === 'revoked' && Object.keys(result).length === 1)
    return
  }
  check(result.kind === 'ticket' && Object.keys(result).length === 2 && 'ticket' in result && token(result.ticket))
  return result.ticket
}
