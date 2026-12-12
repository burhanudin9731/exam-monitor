# ExamMonitor

ExamMonitor is a practice-exam app with candidate invitation codes, server-persisted answers and results, camera observations, and an invigilator dashboard. Camera frames and face landmarks stay in the candidate's browser; only event labels such as “face not detected” or “head turned” are sent to the server for human review. These observations are not proof of cheating or identity.

## Run locally

Requires Node.js 24 or later.

1. Copy `.env.example` to `.env`.
2. Set a private local invigilator password and a long random `SESSION_SECRET`.
3. Run `npm install`, then `npm run dev`.
4. Open `http://localhost:5173/admin` and sign in with the local values from `.env`.
5. Create an invitation for a candidate and share the generated link.

Local development uses a SQLite file at `data/exam-monitor.sqlite`. The database is ignored by Git. Local invitation links use `localhost` and only work on the same computer.

## Invigilator notifications

The dashboard refreshes every four seconds and shows exam starts, results, and monitoring observations. Enter the recipient address in the dashboard's **Invigilator alert email** field. To enable delivery, configure `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM` in the server environment. `INVIGILATOR_ALERT_EMAIL` is an optional environment fallback for the recipient. SMTP credentials belong in environment variables, never in source control.

The app sends an email when a candidate starts and when a reviewable camera observation is recorded. Repeated emails for the same event type are throttled. A missing SMTP configuration or delivery failure is visible in the dashboard.

## Deploy to Render

1. Push this project to a Git provider connected to your Render account.
2. In Render, create a **Blueprint** from the repository and review the service/database plans and any costs before applying.
3. Supply the `INVIGILATOR_USERNAME` and a strong `INVIGILATOR_PASSWORD` when prompted.
4. After creation, add the SMTP settings in the web service environment to enable email alerts.
5. Open `/admin` on the Render HTTPS URL, sign in, set your recipient email in the dashboard, and create candidate invitations there.

The `render.yaml` Blueprint provisions a web service and PostgreSQL database. The database connection, session-signing key, and public service URL are provided by Render. Invitation links created on localhost cannot be opened on other computers; create and share them from the deployed Render HTTPS address. Do not commit `.env` or paste passwords, database URLs, or SMTP credentials into chat.

## Tests

Run `npm test`, `npm run lint`, and `npm run build`.
