import nodemailer from 'nodemailer'

const smtpHost = process.env.SMTP_HOST
const smtpUser = process.env.SMTP_USER
const smtpPassword = process.env.SMTP_PASSWORD
const smtpFrom = process.env.SMTP_FROM || smtpUser

export const smtpConfigured = Boolean(smtpHost && smtpUser && smtpPassword && smtpFrom)

const transporter = smtpConfigured
  ? nodemailer.createTransport({
      host: smtpHost,
      port: Number(process.env.SMTP_PORT || 587),
      secure: Number(process.env.SMTP_PORT || 587) === 465,
      auth: { user: smtpUser, pass: smtpPassword },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000,
    })
  : null

export async function sendInvigilatorAlert({ to, subject, text }) {
  if (!transporter || !to) return { status: 'not_configured' }

  try {
    await transporter.sendMail({ from: smtpFrom, to, subject, text })
    return { status: 'sent' }
  } catch (error) {
    console.error('Invigilator email delivery failed:', error)
    return {
      status: 'failed',
      error: error instanceof Error ? error.message : 'Unknown email delivery error',
    }
  }
}
