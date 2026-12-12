import 'dotenv/config'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import {
  all,
  closeDatabase,
  databaseKind,
  get,
  initializeDatabase,
  run,
  transaction,
} from './db.js'
import {
  clearSessionCookie,
  createSessionToken,
  getCookie,
  readSessionToken,
  secureStringEqual,
  setSessionCookie,
} from './auth.js'
import { sendInvigilatorAlert, smtpConfigured } from './mailer.js'

const app = express()
const port = Number(process.env.PORT || 3001)
const isProduction = process.env.NODE_ENV === 'production'
const adminCookie = 'invigilator_session'
const candidateCookie = 'exam_session'
const adminSessionSeconds = 8 * 60 * 60
const candidateSessionSeconds = 3 * 60 * 60
const eventDetails = {
  face_missing: 'Face not detected',
  head_turn: 'Head turned away from screen',
  multiple_faces: 'Multiple faces detected',
}

if (isProduction) {
  const missingEnvironmentVariables = ['DATABASE_URL', 'INVIGILATOR_USERNAME', 'INVIGILATOR_PASSWORD']
    .filter((key) => !process.env[key])
  if (missingEnvironmentVariables.length) {
    throw new Error(`Production is missing required environment variables: ${missingEnvironmentVariables.join(', ')}.`)
  }
}

app.disable('x-powered-by')
app.set('trust proxy', isProduction ? 1 : false)
app.use(express.json({ limit: '16kb' }))
app.use((_request, response, next) => {
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('X-Frame-Options', 'DENY')
  response.setHeader('Referrer-Policy', 'same-origin')
  next()
})

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => response.status(429).json({ error: 'Too many sign-in attempts. Try again later.' }),
})

const inviteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => response.status(429).json({ error: 'Too many attempts. Try again later.' }),
})

const monitoringEventLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  handler: (_request, response) => response.status(429).json({ error: 'Too many monitoring events. Try again shortly.' }),
})

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function hashCode(code) {
  return createHash('sha256').update(code).digest('hex')
}

function adminUsername() {
  return process.env.INVIGILATOR_USERNAME || 'admin'
}

function adminPassword() {
  return process.env.INVIGILATOR_PASSWORD || 'change-me-local'
}

function publicQuestions(rows) {
  return rows.map((row) => ({
    id: row.id,
    category: row.category,
    question: row.question,
    options: JSON.parse(row.options_json),
  }))
}

function getPublicQuestionRows() {
  return all('SELECT id, category, question, options_json FROM questions ORDER BY id')
}

function requireInvigilator(request, response, next) {
  const session = readSessionToken(getCookie(request, adminCookie))
  if (session?.role !== 'invigilator' || session.username !== adminUsername()) {
    response.status(401).json({ error: 'Please sign in as the invigilator.' })
    return
  }
  request.invigilator = session
  next()
}

async function requireCandidate(request, response, next) {
  const token = readSessionToken(getCookie(request, candidateCookie))
  if (token?.role !== 'candidate') {
    response.status(401).json({ error: 'An active exam session is required.' })
    return
  }

  const session = await get(
    "SELECT id, invite_id, candidate_name, status, started_at, submitted_at, score, total, answers_json FROM exam_sessions WHERE id = ? AND status = 'in_progress'",
    [token.sessionId],
  )
  if (!session) {
    response.status(401).json({ error: 'This exam session is no longer active.' })
    return
  }

  request.examSession = session
  next()
}

async function createEvent(session, eventType, detail, notify = true) {
  const occurredAt = new Date().toISOString()
  const id = randomUUID()
  const alertSettings = notify ? await getAlertSettings() : null
  const deliveryStatus = !notify
    ? 'not_applicable'
    : alertSettings.configured
      ? 'pending'
      : 'not_configured'

  await run(
    'INSERT INTO events (id, session_id, event_type, occurred_at, detail, notification_status) VALUES (?, ?, ?, ?, ?, ?)',
    [id, session.id, eventType, occurredAt, detail, deliveryStatus],
  )

  if (!notify || !alertSettings.configured) return { id, status: deliveryStatus }

  const lastSent = await get(
    "SELECT occurred_at FROM events WHERE session_id = ? AND event_type = ? AND notification_status = 'sent' ORDER BY occurred_at DESC LIMIT 1",
    [session.id, eventType],
  )
  const recentlySent = lastSent && Date.now() - new Date(lastSent.occurred_at).getTime() < 60_000
  if (recentlySent) {
    await run('UPDATE events SET notification_status = ? WHERE id = ?', ['rate_limited', id])
    return { id, status: 'rate_limited' }
  }

  const result = await sendInvigilatorAlert({
    to: alertSettings.recipient,
    subject: `ExamMonitor: ${detail} — ${session.candidate_name}`,
    text: [
      `Candidate: ${session.candidate_name}`,
      `Observation: ${detail}`,
      `Time: ${occurredAt}`,
      '',
      'This is an automated camera observation for invigilator review, not a determination of cheating.',
    ].join('\n'),
  })
  await run('UPDATE events SET notification_status = ? WHERE id = ?', [result.status, id])
  return { id, status: result.status }
}

async function getAlertSettings() {
  const saved = await get(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'invigilator_alert_email'",
  )
  const recipient = saved?.setting_value || process.env.INVIGILATOR_ALERT_EMAIL || ''
  return { recipient, smtpConfigured, configured: smtpConfigured && Boolean(recipient) }
}

app.get('/api/health', (_request, response) => {
  response.json({ status: 'ok', database: databaseKind })
})

app.post('/api/admin/login', loginLimiter, (request, response) => {
  const { username = '', password = '' } = request.body || {}
  if (!secureStringEqual(username, adminUsername()) || !secureStringEqual(password, adminPassword())) {
    response.status(401).json({ error: 'Username or password is incorrect.' })
    return
  }

  const token = createSessionToken(
    { role: 'invigilator', username: adminUsername() },
    adminSessionSeconds,
  )
  setSessionCookie(response, adminCookie, token, adminSessionSeconds)
  response.json({ ok: true })
})

app.post('/api/admin/logout', (_request, response) => {
  clearSessionCookie(response, adminCookie)
  response.json({ ok: true })
})

app.get('/api/admin/session', (request, response) => {
  const session = readSessionToken(getCookie(request, adminCookie))
  response.json({
    authenticated: session?.role === 'invigilator' && session.username === adminUsername(),
  })
})

app.get('/api/admin/dashboard', requireInvigilator, async (_request, response) => {
  const [sessions, events, invites, emailSettings] = await Promise.all([
    all(
      `SELECT s.id, s.candidate_name, s.status, s.started_at, s.submitted_at, s.score, s.total
       FROM exam_sessions s ORDER BY s.started_at DESC LIMIT 100`,
    ),
    all(
      `SELECT e.id, e.event_type, e.occurred_at, e.detail, e.notification_status, s.candidate_name
       FROM events e JOIN exam_sessions s ON s.id = e.session_id
       ORDER BY e.occurred_at DESC LIMIT 100`,
    ),
    all(
      `SELECT id, candidate_name, created_at, expires_at, used_at, disabled
       FROM invites ORDER BY created_at DESC LIMIT 100`,
    ),
    getAlertSettings(),
  ])
  response.json({
    sessions,
    events,
    invites,
    emailConfigured: emailSettings.configured,
    smtpConfigured: emailSettings.smtpConfigured,
    alertEmail: emailSettings.recipient,
  })
})

app.post('/api/admin/invites', requireInvigilator, async (request, response) => {
  const candidateName = String(request.body?.candidateName || '')
    .split('')
    .map((character) => {
      const code = character.charCodeAt(0)
      return code < 32 || code === 127 ? ' ' : character
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  if (!candidateName || candidateName.length > 100) {
    throw new HttpError(400, 'Enter a candidate name of 1 to 100 characters.')
  }

  const code = randomBytes(24).toString('base64url')
  const createdAt = new Date()
  const expiresAt = new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000)
  const publicUrl = (
    process.env.PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    `${request.protocol}://${request.get('host')}`
  ).replace(/\/+$/, '')
  await run(
    'INSERT INTO invites (id, token_hash, candidate_name, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    [randomUUID(), hashCode(code), candidateName, createdAt.toISOString(), expiresAt.toISOString()],
  )

  response.status(201).json({
    code,
    candidateName,
    expiresAt: expiresAt.toISOString(),
    examUrl: `${publicUrl}/?code=${encodeURIComponent(code)}`,
  })
})

app.put('/api/admin/settings/email', requireInvigilator, async (request, response) => {
  const recipient = String(request.body?.email || '').trim()
  if (recipient && (recipient.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))) {
    throw new HttpError(400, 'Enter a valid email address.')
  }

  if (recipient) {
    await run(
      'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value',
      ['invigilator_alert_email', recipient],
    )
  } else {
    await run('DELETE FROM app_settings WHERE setting_key = ?', ['invigilator_alert_email'])
  }

  const settings = await getAlertSettings()
  response.json({
    alertEmail: settings.recipient,
    emailConfigured: settings.configured,
    smtpConfigured: settings.smtpConfigured,
  })
})

app.post('/api/exam/validate', inviteLimiter, async (request, response) => {
  const code = String(request.body?.code || '').trim()
  if (!code || code.length > 128) throw new HttpError(400, 'Enter a valid exam invitation code.')

  const invite = await get(
    'SELECT candidate_name, expires_at, used_at, disabled FROM invites WHERE token_hash = ?',
    [hashCode(code)],
  )
  if (!invite || invite.disabled) throw new HttpError(404, 'That invitation code is not valid.')
  if (invite.used_at) throw new HttpError(409, 'That invitation has already been used.')
  if (new Date(invite.expires_at).getTime() <= Date.now()) {
    throw new HttpError(410, 'That invitation has expired. Contact your invigilator.')
  }

  response.json({ candidateName: invite.candidate_name })
})

app.post('/api/exam/start', inviteLimiter, async (request, response) => {
  const code = String(request.body?.code || '').trim()
  if (!code || code.length > 128) throw new HttpError(400, 'Enter a valid exam invitation code.')

  const invite = await get(
    'SELECT id, candidate_name, expires_at, used_at, disabled FROM invites WHERE token_hash = ?',
    [hashCode(code)],
  )
  if (!invite || invite.disabled) throw new HttpError(404, 'That invitation code is not valid.')
  if (invite.used_at) throw new HttpError(409, 'That invitation has already been used.')

  const startedAt = new Date().toISOString()
  const session = {
    id: randomUUID(),
    invite_id: invite.id,
    candidate_name: invite.candidate_name,
    status: 'in_progress',
    started_at: startedAt,
  }
  const alertSettings = await getAlertSettings()

  await transaction(async (tx) => {
    const claim = await tx.run(
      'UPDATE invites SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ? AND disabled = 0',
      [startedAt, invite.id, startedAt],
    )
    if (!claim.changes) throw new HttpError(409, 'That invitation is expired or already in use.')

    await tx.run(
      "INSERT INTO exam_sessions (id, invite_id, candidate_name, status, started_at, answers_json) VALUES (?, ?, ?, 'in_progress', ?, '{}')",
      [session.id, invite.id, invite.candidate_name, startedAt],
    )
    await tx.run(
      'INSERT INTO events (id, session_id, event_type, occurred_at, detail, notification_status) VALUES (?, ?, ?, ?, ?, ?)',
      [
        randomUUID(),
        session.id,
        'exam_started',
        startedAt,
        'Candidate started the exam',
        alertSettings.configured ? 'pending' : 'not_configured',
      ],
    )
  })

  const token = createSessionToken(
    { role: 'candidate', sessionId: session.id },
    candidateSessionSeconds,
  )
  setSessionCookie(response, candidateCookie, token, candidateSessionSeconds)

  const startEvent = await get(
    "SELECT id FROM events WHERE session_id = ? AND event_type = 'exam_started' ORDER BY occurred_at DESC LIMIT 1",
    [session.id],
  )
  const notification = await createEventNotification(
    startEvent.id,
    session,
    'Candidate started the exam',
    alertSettings,
  )
  const questions = publicQuestions(await getPublicQuestionRows())
  response.status(201).json({ sessionId: session.id, candidateName: invite.candidate_name, questions, notificationStatus: notification.status })
})

async function createEventNotification(eventId, session, detail, alertSettings) {
  if (!alertSettings.configured) return { status: 'not_configured' }

  const result = await sendInvigilatorAlert({
    to: alertSettings.recipient,
    subject: `ExamMonitor: ${detail} — ${session.candidate_name}`,
    text: [
      `Candidate: ${session.candidate_name}`,
      `Observation: ${detail}`,
      `Time: ${session.started_at}`,
      '',
      'This is an automated session notification for invigilator review.',
    ].join('\n'),
  })
  await run('UPDATE events SET notification_status = ? WHERE id = ?', [result.status, eventId])
  return result
}

app.get('/api/exam/questions', requireCandidate, async (_request, response) => {
  response.json(publicQuestions(await getPublicQuestionRows()))
})

app.post('/api/exam/answer', requireCandidate, async (request, response) => {
  const questionId = Number(request.body?.questionId)
  const optionIndex = Number(request.body?.optionIndex)
  const question = await get('SELECT id, options_json FROM questions WHERE id = ?', [questionId])
  if (!question || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= JSON.parse(question.options_json).length) {
    throw new HttpError(400, 'That answer is not valid.')
  }

  await transaction(async (tx) => {
    const activeSession = await tx.get(
      "SELECT answers_json FROM exam_sessions WHERE id = ? AND status = 'in_progress'",
      [request.examSession.id],
    )
    if (!activeSession) throw new HttpError(401, 'This exam session is no longer active.')
    const answers = JSON.parse(activeSession.answers_json || '{}')
    answers[questionId] = optionIndex
    await tx.run('UPDATE exam_sessions SET answers_json = ? WHERE id = ?', [
      JSON.stringify(answers),
      request.examSession.id,
    ])
  })
  response.json({ saved: true })
})

app.post('/api/exam/events', requireCandidate, monitoringEventLimiter, async (request, response) => {
  const eventType = request.body?.type
  const detail = eventDetails[eventType]
  if (!detail) throw new HttpError(400, 'That monitoring event is not supported.')

  const previous = await get(
    'SELECT occurred_at FROM events WHERE session_id = ? AND event_type = ? ORDER BY occurred_at DESC LIMIT 1',
    [request.examSession.id, eventType],
  )
  if (previous && Date.now() - new Date(previous.occurred_at).getTime() < 8000) {
    response.status(202).json({ recorded: false, reason: 'duplicate_recent_event' })
    return
  }

  const notification = await createEvent(request.examSession, eventType, detail)
  response.status(201).json({ recorded: true, notificationStatus: notification.status })
})

app.post('/api/exam/submit', requireCandidate, async (request, response) => {
  const session = request.examSession
  const clientAnswers = request.body?.answers
  const answers = clientAnswers && typeof clientAnswers === 'object' && !Array.isArray(clientAnswers)
    ? { ...JSON.parse(session.answers_json || '{}'), ...clientAnswers }
    : JSON.parse(session.answers_json || '{}')
  const questions = await all('SELECT id, options_json, correct_index FROM questions')
  const normalizedAnswers = {}
  let score = 0

  for (const question of questions) {
    const answer = Number(answers[question.id])
    const optionCount = JSON.parse(question.options_json).length
    if (Number.isInteger(answer) && answer >= 0 && answer < optionCount) {
      normalizedAnswers[question.id] = answer
      if (answer === question.correct_index) score += 1
    }
  }

  const submittedAt = new Date().toISOString()
  const updated = await run(
    "UPDATE exam_sessions SET status = 'completed', submitted_at = ?, score = ?, total = ?, answers_json = ? WHERE id = ? AND status = 'in_progress'",
    [submittedAt, score, questions.length, JSON.stringify(normalizedAnswers), session.id],
  )
  if (!updated.changes) throw new HttpError(409, 'This exam has already been submitted.')

  await createEvent(
    { ...session, status: 'completed' },
    'exam_submitted',
    'Candidate submitted the exam',
    false,
  )
  response.json({
    score,
    total: questions.length,
    percentage: Math.round((score / questions.length) * 100),
  })
})

const root = dirname(fileURLToPath(import.meta.url))
const distPath = resolve(root, 'dist')
if (existsSync(distPath)) app.use(express.static(distPath, { index: false }))

app.use('/api', (_request, response) => {
  response.status(404).json({ error: 'API route not found.' })
})

app.get(/.*/, (_request, response, next) => {
  if (!existsSync(resolve(distPath, 'index.html'))) {
    response.status(404).send('Frontend build is missing. Run npm run build.')
    return
  }
  response.sendFile(resolve(distPath, 'index.html'), (error) => {
    if (error) next(error)
  })
})

app.use((error, _request, response, _next) => {
  if (error instanceof HttpError) {
    response.status(error.status).json({ error: error.message })
    return
  }
  if (error instanceof SyntaxError && 'body' in error) {
    response.status(400).json({ error: 'Request body must be valid JSON.' })
    return
  }
  console.error('Request failed:', error)
  response.status(500).json({ error: 'The request could not be completed.' })
})

await initializeDatabase()

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  if (!isProduction) {
    console.warn(`Local invigilator login: ${adminUsername()} / ${adminPassword()}`)
    if (!process.env.SESSION_SECRET) console.warn('Set SESSION_SECRET in .env before exposing this server.')
  }
  const server = createServer(app).listen(port, isProduction ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(`ExamMonitor server listening on port ${port} (${databaseKind})`)
  })

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.close(async () => {
        await closeDatabase()
        process.exit(0)
      })
    })
  }
}

export { app, closeDatabase }
