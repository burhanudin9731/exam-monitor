import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Copy, LogOut, Mail, RefreshCw, ShieldCheck } from 'lucide-react'

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    credentials: 'same-origin',
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || 'The request could not be completed.')
  return data
}

function formatDate(value) {
  return new Date(value).toLocaleString()
}

export default function AdminDashboard() {
  const [authenticated, setAuthenticated] = useState(false)
  const [checkingAuth, setCheckingAuth] = useState(true)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [candidateName, setCandidateName] = useState('')
  const [dashboard, setDashboard] = useState(null)
  const [createdInvite, setCreatedInvite] = useState(null)
  const [error, setError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [creating, setCreating] = useState(false)
  const [alertEmail, setAlertEmail] = useState('')
  const emailDirty = useRef(false)
  const [savingEmail, setSavingEmail] = useState(false)

  useEffect(() => {
    let active = true
    api('/api/admin/session')
      .then(async (session) => {
        if (!session.authenticated) return
        const data = await api('/api/admin/dashboard')
        if (active) {
          setDashboard(data)
          setAlertEmail(data.alertEmail || '')
          emailDirty.current = false
          setAuthenticated(true)
        }
      })
      .catch((requestError) => {
        if (active) {
          setError(requestError.message)
        }
      })
      .finally(() => {
        if (active) setCheckingAuth(false)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    if (!authenticated) return undefined

    let active = true
    async function refreshDashboard() {
      try {
        const data = await api('/api/admin/dashboard')
        if (active) {
          setDashboard(data)
          if (!emailDirty.current) setAlertEmail(data.alertEmail || '')
          setError('')
        }
      } catch (requestError) {
        if (active) setError(requestError.message)
      }
    }

    const timer = window.setInterval(refreshDashboard, 4000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [authenticated])

  async function signIn(event) {
    event.preventDefault()
    setError('')
    try {
      await api('/api/admin/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      })
      setAuthenticated(true)
      setPassword('')
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function createInvite(event) {
    event.preventDefault()
    setCreating(true)
    setError('')
    setCreatedInvite(null)
    try {
      const invite = await api('/api/admin/invites', {
        method: 'POST',
        body: JSON.stringify({ candidateName }),
      })
      setCreatedInvite(invite)
      setCandidateName('')
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setCreating(false)
    }
  }

  async function saveAlertEmail(event) {
    event.preventDefault()
    setSavingEmail(true)
    setError('')
    try {
      const settings = await api('/api/admin/settings/email', {
        method: 'PUT',
        body: JSON.stringify({ email: alertEmail }),
      })
      setDashboard((current) => ({ ...current, ...settings }))
      setAlertEmail(settings.alertEmail)
      emailDirty.current = false
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setSavingEmail(false)
    }
  }

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(createdInvite.examUrl)
      setCopyStatus('Invitation link copied.')
    } catch {
      setCopyStatus('Copy failed. Select and copy the invitation link.')
    }
  }

  async function signOut() {
    try {
      await api('/api/admin/logout', { method: 'POST' })
      setAuthenticated(false)
      setDashboard(null)
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const inviteUrl = createdInvite ? new URL(createdInvite.examUrl) : null
  const inviteIsLocal = inviteUrl
    && ['localhost', '127.0.0.1', '[::1]'].includes(inviteUrl.hostname)

  return (
    <main className="app-shell admin-shell">
      <header className="topbar">
        <a className="brand brand-link" href="/"><ShieldCheck size={23} /> ExamMonitor</a>
        {authenticated && (
          <button className="admin-logout" onClick={signOut}>
            <LogOut size={16} /> Sign out
          </button>
        )}
      </header>

      {checkingAuth ? (
        <div className="admin-login-card"><p>Checking invigilator session...</p></div>
      ) : !authenticated ? (
        <section className="admin-login-card">
          <p className="eyebrow">Invigilator access</p>
          <h1>Sign in to your dashboard</h1>
          <form onSubmit={signIn} className="admin-form">
            <label>
              Username
              <input autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} required />
            </label>
            <label>
              Password
              <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} required />
            </label>
            {error && <p className="admin-error" role="alert">{error}</p>}
            <button className="primary-button" type="submit">Sign in</button>
          </form>
        </section>
      ) : (
        <section className="admin-content">
          <div className="admin-title-row">
            <div>
              <p className="eyebrow">Invigilator workspace</p>
              <h1>Exam sessions</h1>
            </div>
            <div className="refresh-status"><RefreshCw size={15} /> Refreshes every 4 seconds</div>
          </div>

          <div className={dashboard?.emailConfigured ? 'email-status configured' : 'email-status'}>
            <Mail size={17} />
            {dashboard?.emailConfigured
              ? `Email alerts will be sent to ${dashboard.alertEmail}.`
              : dashboard?.alertEmail
                ? `Recipient ${dashboard.alertEmail} is saved, but SMTP still needs to be configured.`
              : dashboard?.smtpConfigured
                ? `SMTP is ready. Save a recipient email below to receive alerts.`
                : 'Save your email below, then configure SMTP to enable email alerts.'}
          </div>
          <form className="admin-form email-settings-form" onSubmit={saveAlertEmail}>
            <label>
              Invigilator alert email
              <input
                type="email"
                maxLength="254"
                autoComplete="email"
                value={alertEmail}
                onChange={(event) => {
                  setAlertEmail(event.target.value)
                  emailDirty.current = true
                }}
                placeholder="you@example.com"
              />
            </label>
            <button className="secondary-button" type="submit" disabled={savingEmail}>
              {savingEmail ? 'Saving...' : 'Save email'}
            </button>
          </form>
          <p className="review-note">
            Camera events are observations for your review, not automatic findings of cheating. Invitation names are assigned by you and are not verified by face recognition. Configure SMTP_HOST, SMTP_USER, SMTP_PASSWORD, and SMTP_FROM privately in the server or Render environment.
          </p>

          <div className="admin-grid">
            <section className="admin-card invite-card">
              <h2>Create a candidate invitation</h2>
              <p>Assign a name, then share the single-use link with that candidate.</p>
              <form className="admin-form invite-form" onSubmit={createInvite}>
                <label>
                  Candidate name
                  <input maxLength="100" value={candidateName} onChange={(event) => setCandidateName(event.target.value)} placeholder="e.g. Alex Morgan" required />
                </label>
                <button className="primary-button" disabled={creating}>{creating ? 'Creating...' : 'Create invitation'}</button>
              </form>
              {createdInvite && (
                <div className="created-invite">
                  <strong>Invitation for {createdInvite.candidateName}</strong>
                  <div className="invite-link-row">
                    <input aria-label="Invitation link" readOnly value={createdInvite.examUrl} onFocus={(event) => event.target.select()} />
                    <button className="secondary-button" onClick={copyInvite}><Copy size={15} /> Copy</button>
                  </div>
                  {inviteIsLocal && (
                    <span className="invite-local-warning" role="status">
                      This link uses localhost and only works on this computer. Deploy ExamMonitor to Render, then create and share an invitation from its HTTPS address.
                    </span>
                  )}
                  {inviteUrl && !inviteIsLocal && inviteUrl.protocol !== 'https:' && (
                    <span className="invite-local-warning" role="status">
                      This link is not HTTPS. Candidates on other computers need the deployed HTTPS address for camera access.
                    </span>
                  )}
                  <span>Expires {formatDate(createdInvite.expiresAt)} · This code is shown only once.</span>
                  {copyStatus && <span role="status">{copyStatus}</span>}
                </div>
              )}
            </section>

            <section className="admin-card">
              <h2>Recent sessions</h2>
              {dashboard?.sessions?.length ? (
                <div className="table-scroll">
                  <table>
                    <thead><tr><th>Candidate</th><th>Status</th><th>Started</th><th>Score</th></tr></thead>
                    <tbody>
                      {dashboard.sessions.map((session) => (
                        <tr key={session.id}>
                          <td>{session.candidate_name}</td>
                          <td><span className={`session-status ${session.status}`}>{session.status.replace('_', ' ')}</span></td>
                          <td>{formatDate(session.started_at)}</td>
                          <td>{session.score == null ? '—' : `${session.score}/${session.total}`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : <p className="empty-admin">No candidates have started an exam yet.</p>}
            </section>

            <section className="admin-card event-card">
              <h2><AlertTriangle size={18} /> Monitoring observations</h2>
              {dashboard?.events?.length ? (
                <div className="event-list">
                  {dashboard.events.map((item) => (
                    <article className="admin-event" key={item.id}>
                      <div>
                        <strong>{item.candidate_name}</strong>
                        <p>{item.detail}</p>
                        <time>{formatDate(item.occurred_at)}</time>
                      </div>
                      <span className={`delivery-status ${item.notification_status}`}>
                        {item.notification_status === 'sent' ? 'Email sent' : item.notification_status.replaceAll('_', ' ')}
                      </span>
                    </article>
                  ))}
                </div>
              ) : <p className="empty-admin">No monitoring events recorded yet.</p>}
            </section>

            <section className="admin-card">
              <h2>Invitations</h2>
              {dashboard?.invites?.length ? (
                <div className="table-scroll">
                  <table>
                    <thead><tr><th>Candidate</th><th>Created</th><th>State</th></tr></thead>
                    <tbody>
                      {dashboard.invites.map((invite) => {
                        const state = invite.disabled
                          ? 'disabled'
                          : invite.used_at
                            ? 'used'
                            : new Date(invite.expires_at) <= new Date()
                              ? 'expired'
                              : 'unused'
                        return (
                          <tr key={invite.id}>
                            <td>{invite.candidate_name}</td>
                            <td>{formatDate(invite.created_at)}</td>
                            <td>{state}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ) : <p className="empty-admin">No invitations created yet.</p>}
            </section>
          </div>
          {error && <p className="admin-error" role="alert">{error}</p>}
        </section>
      )}
    </main>
  )
}
