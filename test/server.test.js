import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'exam-monitor-test-'))
process.env.NODE_ENV = 'test'
process.env.DATABASE_PATH = join(temporaryDirectory, 'test.sqlite')
process.env.INVIGILATOR_USERNAME = 'test-invigilator'
process.env.INVIGILATOR_PASSWORD = 'test-password'
process.env.SESSION_SECRET = 'test-only-session-secret'
process.env.DATABASE_URL = ''
for (const name of [
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_FROM',
  'INVIGILATOR_ALERT_EMAIL',
]) {
  process.env[name] = ''
}

const { app, closeDatabase } = await import('../server.js')
const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`

async function post(path, body, cookie = '') {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  })
  return { response, data: await response.json() }
}

after(async () => {
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
  await closeDatabase()
  rmSync(temporaryDirectory, { recursive: true, force: true })
})

test('invigilator can issue a single-use invitation and review a candidate session', async () => {
  const unauthorized = await fetch(`${baseUrl}/api/admin/dashboard`)
  assert.equal(unauthorized.status, 401)

  const login = await post('/api/admin/login', {
    username: 'test-invigilator',
    password: 'test-password',
  })
  assert.equal(login.response.status, 200)
  const adminCookie = login.response.headers.get('set-cookie').split(';')[0]

  const unauthorizedEmailUpdate = await fetch(`${baseUrl}/api/admin/settings/email`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'invigilator@example.com' }),
  })
  assert.equal(unauthorizedEmailUpdate.status, 401)

  const invalidEmailUpdate = await fetch(`${baseUrl}/api/admin/settings/email`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ email: 'not-an-email' }),
  })
  assert.equal(invalidEmailUpdate.status, 400)

  const emailUpdate = await fetch(`${baseUrl}/api/admin/settings/email`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
    body: JSON.stringify({ email: 'invigilator@example.com' }),
  })
  const emailSettings = await emailUpdate.json()
  assert.equal(emailUpdate.status, 200)
  assert.equal(emailSettings.alertEmail, 'invigilator@example.com')
  assert.equal(emailSettings.emailConfigured, false)

  process.env.PUBLIC_URL = 'https://exam-monitor.example'
  const invitation = await post('/api/admin/invites', { candidateName: 'Practice Candidate' }, adminCookie)
  process.env.PUBLIC_URL = ''
  assert.equal(invitation.response.status, 201)
  assert.match(invitation.data.examUrl, /code=/)
  assert.match(invitation.data.examUrl, /^https:\/\/exam-monitor\.example\//)

  const validation = await post('/api/exam/validate', { code: invitation.data.code })
  assert.equal(validation.data.candidateName, 'Practice Candidate')

  const start = await post('/api/exam/start', { code: invitation.data.code })
  assert.equal(start.response.status, 201)
  assert.equal(start.data.questions.length, 5)
  const candidateCookie = start.response.headers.get('set-cookie').split(';')[0]

  const questions = await fetch(`${baseUrl}/api/exam/questions`, {
    headers: { Cookie: candidateCookie },
  })
  const questionData = await questions.json()
  assert.equal(questions.status, 200)
  assert.equal('answer' in questionData[0], false)

  const answer = await post(
    '/api/exam/answer',
    { questionId: 1, optionIndex: 0 },
    candidateCookie,
  )
  assert.equal(answer.response.status, 200)

  const event = await post('/api/exam/events', { type: 'head_turn' }, candidateCookie)
  assert.equal(event.response.status, 201)
  assert.equal(event.data.notificationStatus, 'not_configured')

  const submitted = await post(
    '/api/exam/submit',
    { answers: { 1: 0 } },
    candidateCookie,
  )
  assert.equal(submitted.response.status, 200)
  assert.equal(submitted.data.score, 1)

  const dashboard = await fetch(`${baseUrl}/api/admin/dashboard`, {
    headers: { Cookie: adminCookie },
  })
  const dashboardData = await dashboard.json()
  assert.equal(dashboard.status, 200)
  assert.equal(dashboardData.sessions[0].candidate_name, 'Practice Candidate')
  assert.equal(dashboardData.alertEmail, 'invigilator@example.com')
  assert.equal(dashboardData.smtpConfigured, false)
  assert.ok(dashboardData.events.some((item) => item.detail === 'Candidate started the exam'))
  assert.ok(dashboardData.events.some((item) => item.detail === 'Head turned away from screen'))

  const reused = await post('/api/exam/start', { code: invitation.data.code })
  assert.equal(reused.response.status, 409)
})
