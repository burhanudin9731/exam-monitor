import { createHmac, timingSafeEqual } from 'node:crypto'

const isProduction = process.env.NODE_ENV === 'production'
const secret = process.env.SESSION_SECRET || 'local-development-only-secret'

if (isProduction && !process.env.SESSION_SECRET) {
  throw new Error('SESSION_SECRET must be set in production.')
}

function sign(value) {
  return createHmac('sha256', secret).update(value).digest('base64url')
}

export function createSessionToken(payload, maxAgeSeconds) {
  const body = Buffer.from(
    JSON.stringify({ ...payload, expiresAt: Date.now() + maxAgeSeconds * 1000 }),
  ).toString('base64url')
  return `${body}.${sign(body)}`
}

export function readSessionToken(token) {
  if (!token) return null

  const [body, signature] = token.split('.')
  if (!body || !signature) return null

  const expected = Buffer.from(sign(body))
  const received = Buffer.from(signature)
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    return payload.expiresAt > Date.now() ? payload : null
  } catch {
    return null
  }
}

export function getCookie(request, name) {
  const header = request.headers.cookie || ''
  const cookie = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))
  return cookie ? cookie.slice(name.length + 1) : ''
}

export function setSessionCookie(response, name, token, maxAgeSeconds) {
  const secure = isProduction ? '; Secure' : ''
  response.setHeader(
    'Set-Cookie',
    `${name}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure}`,
  )
}

export function clearSessionCookie(response, name) {
  const secure = isProduction ? '; Secure' : ''
  response.setHeader(
    'Set-Cookie',
    `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
  )
}

export function secureStringEqual(actual, expected) {
  const actualHash = createHmac('sha256', secret).update(String(actual)).digest()
  const expectedHash = createHmac('sha256', secret).update(String(expected)).digest()
  return timingSafeEqual(actualHash, expectedHash)
}
