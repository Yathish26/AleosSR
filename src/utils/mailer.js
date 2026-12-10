import nodemailer from 'nodemailer'

// Emails go out through Gmail using an App Password (GMAIL_USER + GMAIL_APP_PASSWORD in .env).
// If either is missing, emails are just logged to the console instead.
const user = process.env.GMAIL_USER?.trim()
// Google shows the app password in groups of 4 ("abcd efgh ijkl mnop") — spaces are removed
const pass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, '')

const transporter =
  user && pass
    ? nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: { user, pass },
        // Fail within seconds, not minutes, so a payment page waiting on an invoice email isn't stuck
        connectionTimeout: 15000,
        greetingTimeout: 10000,
        socketTimeout: 30000,
      })
    : null

export const isEmailConfigured = Boolean(transporter)

// Check the Gmail login once at startup so a wrong app password shows up in the server log right away
if (transporter) {
  transporter
    .verify()
    .then(() => console.log(`Email: sending via Gmail as ${user}`))
    .catch((err) => console.error(`Email: Gmail login failed for ${user} — check GMAIL_APP_PASSWORD (${err.message})`))
} else {
  console.log('Email: GMAIL_USER / GMAIL_APP_PASSWORD not set — emails will only be logged')
}

// The public website, used for every link in emails.
// SITE_URL in .env wins; in development the local site (first CLIENT_ORIGIN entry) is used;
// otherwise it's always the live site — never localhost.
const PRODUCTION_SITE_URL = 'https://www.aleos.co.in'

export function siteUrl() {
  const configured = process.env.SITE_URL?.trim()
  if (configured) return configured.replace(/\/$/, '')
  if (process.env.NODE_ENV === 'development') {
    const origin = process.env.CLIENT_ORIGIN?.split(',')[0]?.trim()
    if (origin && origin !== '*') return origin.replace(/\/$/, '')
  }
  return PRODUCTION_SITE_URL
}

// Where members log in, for links in emails
export function memberLoginLink() {
  return `${siteUrl()}/login`
}

// attachments: nodemailer's format, e.g. [{ filename: 'invoice.pdf', content: buffer }]
// bcc: hidden copy, e.g. ALEOS's own inbox keeping a copy of every invoice
export async function sendMail({ to, bcc, subject, text, html, attachments }) {
  if (!transporter) {
    const files = attachments?.length ? ` | attachments: ${attachments.map((a) => a.filename).join(', ')}` : ''
    console.log(`[email not configured] To: ${to}${bcc ? ` (bcc ${bcc})` : ''} | ${subject} | ${text}${files}`)
    return
  }
  const fromName = process.env.MAIL_FROM_NAME?.trim() || 'ALEOS'
  await transporter.sendMail({ from: `"${fromName}" <${user}>`, to, bcc, subject, text, html, attachments })
}
