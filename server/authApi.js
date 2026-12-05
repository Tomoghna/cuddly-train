import { randomBytes, randomUUID, createHash, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import express from 'express'

const scrypt = promisify(scryptCallback)
const SESSION_COOKIE_NAME = 'fiss_session'
const OAUTH_STATE_COOKIE_NAME = 'fiss_oauth_state'
const SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000
const OAUTH_STATE_DURATION_SECONDS = 10 * 60
const PASSWORD_MIN_LENGTH = 12
const PASSWORD_MAX_LENGTH = 128
const scryptOptions = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex')
}

export function readSessionCookie(cookieHeader = '') {
  for (const part of cookieHeader.split(';')) {
    const [name, ...valueParts] = part.trim().split('=')
    if (name === SESSION_COOKIE_NAME) return valueParts.join('=')
  }
  return null
}

function getAllowedOrigins() {
  const configuredOrigins = process.env.FRONTEND_ORIGIN
  const origins = configuredOrigins
    ? configuredOrigins.split(',').map((origin) => new URL(origin.trim()).origin)
    : process.env.NODE_ENV === 'production'
      ? []
      : ['http://localhost:5173', 'http://127.0.0.1:5173']
  return [...new Set(origins)]
}

function getCookieSettings() {
  const secure = process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production'
  const sameSite = (process.env.COOKIE_SAME_SITE || 'Lax').toLowerCase()
  if (!['lax', 'strict', 'none'].includes(sameSite)) {
    throw new Error('COOKIE_SAME_SITE must be Lax, Strict, or None.')
  }
  if (sameSite === 'none' && !secure) {
    throw new Error('COOKIE_SAME_SITE=None requires COOKIE_SECURE=true.')
  }
  return { secure, sameSite: sameSite[0].toUpperCase() + sameSite.slice(1) }
}

function setCookie(response, name, value, maxAgeSeconds, { httpOnly = true } = {}) {
  const { secure, sameSite } = getCookieSettings()
  const cookie = [
    `${name}=${value}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    `SameSite=${sameSite}`,
    ...(httpOnly ? ['HttpOnly'] : []),
    ...(secure ? ['Secure'] : []),
  ].join('; ')
  response.append('Set-Cookie', cookie)
}

function clearCookie(response, name) {
  setCookie(response, name, '', 0)
}

function normalizeEmail(email) {
  if (typeof email !== 'string') return null
  const normalized = email.trim().toLowerCase()
  return normalized.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)
    ? normalized
    : null
}

function normalizeUsername(username) {
  if (typeof username !== 'string') return null
  const normalized = username.trim().replace(/\s+/g, ' ')
  return normalized.length >= 2
    && normalized.length <= 24
    && /^[\p{L}\p{N}_. -]+$/u.test(normalized)
    ? normalized
    : null
}

async function hashPassword(password) {
  const salt = randomBytes(16).toString('base64url')
  const derivedKey = await scrypt(password, salt, 64, scryptOptions)
  return `scrypt$${salt}$${Buffer.from(derivedKey).toString('base64url')}`
}

async function verifyPassword(password, passwordHash) {
  if (!passwordHash) {
    await scrypt(password, 'fiss-invalid-login-salt', 64, scryptOptions)
    return false
  }
  const [algorithm, salt, expectedEncoded] = passwordHash.split('$')
  if (algorithm !== 'scrypt' || !salt || !expectedEncoded) return false
  const expected = Buffer.from(expectedEncoded, 'base64url')
  const actual = Buffer.from(await scrypt(password, salt, expected.length, scryptOptions))
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

function publicProfile(accountStore, userId) {
  return accountStore.getProfile(userId)
}

function createLoginSession(accountStore, response, user) {
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString()
  accountStore.createSession(hashSessionToken(token), user.id, expiresAt)
  setCookie(response, SESSION_COOKIE_NAME, token, SESSION_DURATION_MS / 1000)
  response.json({ user: publicProfile(accountStore, user.id) })
}

function attachAuthUser(accountStore) {
  return (request, _response, next) => {
    const token = readSessionCookie(request.headers.cookie)
    request.authUser = token
      ? accountStore.getUserForSession(hashSessionToken(token))
      : null
    next()
  }
}

function createAuthRateLimiter() {
  const attempts = new Map()
  return (request, response, next) => {
    const now = Date.now()
    const key = request.ip || request.socket.remoteAddress || 'unknown'
    const previous = attempts.get(key)
    const current = previous && now - previous.startedAt < 60_000
      ? previous
      : { startedAt: now, count: 0 }
    current.count += 1
    attempts.set(key, current)
    if (attempts.size > 2_000) {
      for (const [ip, entry] of attempts) {
        if (now - entry.startedAt >= 60_000) attempts.delete(ip)
      }
    }
    if (current.count > 12) {
      response.status(429).json({ error: 'Too many sign-in attempts. Try again in a minute.' })
      return
    }
    next()
  }
}

function getGoogleConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET
  const callbackUrl = process.env.GOOGLE_CALLBACK_URL
    || (process.env.NODE_ENV === 'production'
      ? null
      : 'http://localhost:3001/api/auth/google/callback')
  return {
    clientId,
    clientSecret,
    callbackUrl,
    enabled: Boolean(clientId && clientSecret && callbackUrl),
  }
}

function safeEquals(left, right) {
  if (!left || !right) return false
  const leftBuffer = Buffer.from(left)
  const rightBuffer = Buffer.from(right)
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer)
}

function createGoogleUsername(accountStore, suggestedName, email) {
  const normalizedBase = normalizeUsername(suggestedName)
    || normalizeUsername(email.split('@')[0])
    || 'Player'
  if (accountStore.isUsernameAvailable(normalizedBase)) return normalizedBase

  for (let suffix = 2; suffix <= 9999; suffix += 1) {
    const suffixText = ` ${suffix}`
    const candidate = `${normalizedBase.slice(0, 24 - suffixText.length)}${suffixText}`
    if (accountStore.isUsernameAvailable(candidate)) return candidate
  }
  return `Player ${randomUUID().slice(0, 8)}`
}

export function createAuthRouter(accountStore) {
  const router = express.Router()
  const origins = getAllowedOrigins()
  const google = getGoogleConfig()
  google.enabled = google.enabled && origins.length > 0
  const rateLimitAuth = createAuthRateLimiter()

  accountStore.cleanupExpiredSessions()

  router.use((request, response, next) => {
    response.set('Cache-Control', 'no-store')
    const origin = request.get('Origin')
    if (origin && origins.includes(origin)) {
      response.set('Access-Control-Allow-Origin', origin)
      response.set('Access-Control-Allow-Credentials', 'true')
      response.vary('Origin')
    }
    if (request.method === 'OPTIONS') {
      if (origin && !origins.includes(origin)) {
        response.status(403).end()
        return
      }
      response.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      response.set('Access-Control-Allow-Headers', 'Content-Type')
      response.status(204).end()
      return
    }
    if (origin && !origins.includes(origin)) {
      response.status(403).json({ error: 'This origin is not allowed.' })
      return
    }
    next()
  })

  router.get('/auth/config', (_request, response) => {
    response.json({ googleLoginEnabled: google.enabled })
  })

  router.get('/auth/me', attachAuthUser(accountStore), (request, response) => {
    response.json({ user: request.authUser ? publicProfile(accountStore, request.authUser.id) : null })
  })

  router.post('/auth/register', rateLimitAuth, async (request, response) => {
    const email = normalizeEmail(request.body?.email)
    const username = normalizeUsername(request.body?.username)
    const password = request.body?.password
    if (!email || !username || typeof password !== 'string'
      || password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
      response.status(400).json({
        error: `Enter a valid email, a 2-24 character username, and a password between ${PASSWORD_MIN_LENGTH} and ${PASSWORD_MAX_LENGTH} characters.`,
      })
      return
    }

    const passwordHash = await hashPassword(password)
    try {
      const user = accountStore.createUser({
        id: randomUUID(),
        email,
        username,
        passwordHash,
      })
      createLoginSession(accountStore, response, user)
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR'
        && /^UNIQUE constraint failed: users\.(email|username|id)$/.test(error.message)) {
        response.status(409).json({ error: 'That email or username is already registered.' })
        return
      }
      throw error
    }
  })

  router.post('/auth/login', rateLimitAuth, async (request, response) => {
    const email = normalizeEmail(request.body?.email)
    const password = request.body?.password
    if (!email || typeof password !== 'string' || password.length > PASSWORD_MAX_LENGTH) {
      response.status(400).json({ error: 'Enter a valid email and password.' })
      return
    }
    const user = accountStore.getUserByEmail(email)
    if (!await verifyPassword(password, user?.password_hash)) {
      response.status(401).json({ error: 'Email or password is incorrect.' })
      return
    }
    createLoginSession(accountStore, response, user)
  })

  router.post('/auth/logout', attachAuthUser(accountStore), (request, response) => {
    const token = readSessionCookie(request.headers.cookie)
    if (token) accountStore.revokeSession(hashSessionToken(token))
    clearCookie(response, SESSION_COOKIE_NAME)
    response.json({ ok: true })
  })

  router.get('/leaderboard', (request, response) => {
    const metric = request.query.by || 'rating'
    if (typeof metric !== 'string' || !['rating', 'wins', 'winRate', 'points'].includes(metric)) {
      response.status(400).json({ error: 'Choose rating, wins, winRate, or points.' })
      return
    }
    response.json({ leaderboard: accountStore.getLeaderboard(metric), metric })
  })

  router.get('/auth/google', (_request, response) => {
    if (!google.enabled) {
      response.status(503).json({ error: 'Google sign-in is not configured on this server.' })
      return
    }
    const state = randomBytes(32).toString('base64url')
    setCookie(response, OAUTH_STATE_COOKIE_NAME, state, OAUTH_STATE_DURATION_SECONDS)
    const authorizationUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    authorizationUrl.search = new URLSearchParams({
      client_id: google.clientId,
      redirect_uri: google.callbackUrl,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    }).toString()
    response.redirect(authorizationUrl.toString())
  })

  router.get('/auth/google/callback', async (request, response) => {
    const stateToken = request.query.state
    const stateCookie = request.headers.cookie?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${OAUTH_STATE_COOKIE_NAME}=`))
      ?.slice(OAUTH_STATE_COOKIE_NAME.length + 1)
    clearCookie(response, OAUTH_STATE_COOKIE_NAME)
    if (typeof stateToken !== 'string' || !safeEquals(stateToken, stateCookie)) {
      response.status(400).send('Google sign-in state is invalid or expired. Please try again.')
      return
    }
    if (typeof request.query.code !== 'string' || !google.enabled) {
      response.status(400).send('Google sign-in could not be completed.')
      return
    }

    try {
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: request.query.code,
          client_id: google.clientId,
          client_secret: google.clientSecret,
          redirect_uri: google.callbackUrl,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(8_000),
      })
      if (!tokenResponse.ok) {
        response.status(401).send('Google sign-in could not be verified. Please try again.')
        return
      }
      const tokens = await tokenResponse.json()
      if (typeof tokens.access_token !== 'string') {
        response.status(401).send('Google sign-in did not return a valid access token.')
        return
      }
      const profileResponse = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { authorization: `Bearer ${tokens.access_token}` },
        signal: AbortSignal.timeout(8_000),
      })
      if (!profileResponse.ok) {
        response.status(401).send('Google account details could not be verified. Please try again.')
        return
      }
      const googleProfile = await profileResponse.json()
      const email = normalizeEmail(googleProfile.email)
      if (!email || typeof googleProfile.sub !== 'string' || googleProfile.email_verified !== true) {
        response.status(401).send('Google must provide a verified email address to create an account.')
        return
      }

      let user = accountStore.getUserByGoogleSub(googleProfile.sub)
      if (!user) {
        user = accountStore.getUserByEmail(email)
        if (user) {
          if (user.google_sub && user.google_sub !== googleProfile.sub) {
            response.status(409).send('This email is already linked to another Google account.')
            return
          }
          accountStore.linkGoogleAccount(user.id, googleProfile.sub)
          user = accountStore.getUserByEmail(email)
        } else {
          user = accountStore.createUser({
            id: randomUUID(),
            email,
            username: createGoogleUsername(accountStore, googleProfile.name, email),
            googleSub: googleProfile.sub,
          })
        }
      }

      const token = randomBytes(32).toString('base64url')
      const expiresAt = new Date(Date.now() + SESSION_DURATION_MS).toISOString()
      accountStore.createSession(hashSessionToken(token), user.id, expiresAt)
      setCookie(response, SESSION_COOKIE_NAME, token, SESSION_DURATION_MS / 1000)
      const origin = getAllowedOrigins()[0]
      if (!origin) {
        response.status(500).send('FRONTEND_ORIGIN must be configured for Google sign-in.')
        return
      }
      response.redirect(origin)
    } catch (error) {
      console.error('Google OAuth request failed.', error)
      response.status(502).send('Google sign-in could not be completed. Please try again.')
    }
  })

  return router
}
