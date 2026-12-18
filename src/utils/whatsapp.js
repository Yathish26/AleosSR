// Sends WhatsApp template messages through Fast2SMS (https://docs.fast2sms.com):
//  - "auth_otp" (Authentication): "{{1}} is your verification code. For your security, do not share this code."
//  - "points_credited" (Utility): points added after a purchase at a shop
//
// .env:
//   FAST2API                     — Fast2SMS API key (Dev API page in the Fast2SMS panel)
//   FAST2SMS_OTP_MESSAGE_ID      — optional, auth_otp's Message ID in WhatsApp Manager → Templates (default 54303)
//   FAST2SMS_POINTS_MESSAGE_ID   — optional, points_credited's Message ID (default 54310)

const API_URL = 'https://www.fast2sms.com/dev/whatsapp'
const DEFAULT_OTP_MESSAGE_ID = '54303'

export const isWhatsappConfigured = Boolean(process.env.FAST2API?.trim())

// "points_credited" Utility template — {{1}} shop, {{2}} bill amount, {{3}} points earned, {{4}} balance
const DEFAULT_POINTS_MESSAGE_ID = '54310'

// mobile: 10-digit Indian number. Throws if Fast2SMS doesn't accept the message.
export async function sendWhatsappOtp(mobile, code) {
  // The template's one variable {{1}} is the code
  return sendTemplate(mobile, process.env.FAST2SMS_OTP_MESSAGE_ID?.trim() || DEFAULT_OTP_MESSAGE_ID, [code])
}

// Tells a member their points were added. Throws if Fast2SMS doesn't accept the message.
export async function sendWhatsappPointsCredited(mobile, { shop, amount, points, balance }) {
  return sendTemplate(mobile, process.env.FAST2SMS_POINTS_MESSAGE_ID?.trim() || DEFAULT_POINTS_MESSAGE_ID, [
    shop,
    Number(amount).toLocaleString('en-IN'),
    String(points),
    String(balance),
  ])
}

// values fill the template's {{1}}, {{2}}, … in order
async function sendTemplate(mobile, messageId, values) {
  if (!isWhatsappConfigured) {
    // Without a key, development just logs the message so the flow can be tested
    console.log(`[whatsapp] FAST2API not set — template ${messageId} to ${mobile}: ${values.join(' | ')}`)
    return
  }

  const params = new URLSearchParams({
    authorization: process.env.FAST2API.trim(),
    message_id: messageId,
    numbers: mobile,
    // Fast2SMS splits the values on "|", so one inside a value (e.g. a shop name) would shift the rest
    variables_values: values.map((v) => String(v).replace(/\|/g, '/').trim()).join('|'),
  })

  const res = await fetch(`${API_URL}?${params}`, { signal: AbortSignal.timeout(15000) })
  const body = await res.json().catch(() => ({}))
  // Success is { status: true, message, request_id }; errors come back as 400/401/403 with a message
  if (!res.ok || !(body.status === true || body.return === true)) {
    const reason = Array.isArray(body.message) ? body.message.join(', ') : body.message
    throw new Error(`Fast2SMS ${res.status}: ${reason || JSON.stringify(body)}`)
  }
  return body.request_id
}
