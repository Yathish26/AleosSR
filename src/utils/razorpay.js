import crypto from 'node:crypto'

// Razorpay API calls. Needs RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env.
const keyId = process.env.RAZORPAY_KEY_ID?.trim()
const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim()

async function razorpay(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: body && JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error?.description || `Razorpay request failed (${res.status})`)
  return data
}

// ---------- Payments in: Razorpay Standard Checkout (sign-up payment and wallet recharges) ----------
// Needs only RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET, plus PAYMENT_MODE=razorpay to switch it on.
// Until then payments are DUMMY: recorded as paid without charging anything.
export const isCheckoutConfigured = Boolean(keyId && keySecret) && process.env.PAYMENT_MODE?.trim() === 'razorpay'
export const razorpayKeyId = keyId

if (isCheckoutConfigured) console.log('Payments: Razorpay Checkout enabled')
else if (process.env.PAYMENT_MODE?.trim() === 'razorpay') {
  console.log('Payments: PAYMENT_MODE=razorpay but RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET are missing — using DUMMY payments')
} else console.log('Payments: DUMMY mode — nothing is charged (set PAYMENT_MODE=razorpay for real payments)')

// Creates the order the browser's Checkout pays. amount is in rupees; Razorpay wants paise.
export async function createOrder({ amount, receipt, notes }) {
  return razorpay('/orders', {
    method: 'POST',
    body: { amount: Math.round(amount * 100), currency: 'INR', receipt, notes },
  })
}

// Checkout hands back { razorpay_order_id, razorpay_payment_id, razorpay_signature }; the signature is
// HMAC-SHA256(order_id + "|" + payment_id) with the key secret. Proves the payment is for our order.
export function isValidPaymentSignature({ orderId, paymentId, signature }) {
  if (!orderId || !paymentId || !signature) return false
  const expected = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex')
  const given = Buffer.from(String(signature))
  return given.length === expected.length && crypto.timingSafeEqual(given, Buffer.from(expected))
}

// ---------- Webhook: Razorpay tells the server about payments even if the merchant's page never reports back ----------
// RAZORPAY_WEBHOOK_SECRET is the secret typed in when creating the webhook in the Razorpay dashboard.
const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET?.trim()
export const isWebhookConfigured = Boolean(webhookSecret)

if (isCheckoutConfigured && !isWebhookConfigured) {
  console.log('Payments: RAZORPAY_WEBHOOK_SECRET not set — the Razorpay webhook is off')
}

// X-Razorpay-Signature is HMAC-SHA256 of the exact request body bytes with the webhook secret
export function isValidWebhookSignature(rawBody, signature) {
  if (!webhookSecret || !rawBody || !signature) return false
  const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex')
  const given = Buffer.from(String(signature))
  return given.length === expected.length && crypto.timingSafeEqual(given, Buffer.from(expected))
}

// Makes sure the money is really taken: checks the payment belongs to the order and is for the full amount,
// and captures it if the account doesn't auto-capture. Returns the captured payment.
export async function capturePayment({ paymentId, orderId, amount }) {
  const paise = Math.round(amount * 100)
  let payment = await razorpay(`/payments/${paymentId}`)
  if (payment.order_id !== orderId || payment.amount !== paise || payment.currency !== 'INR') {
    throw new Error('Payment does not match the order')
  }
  if (payment.status === 'authorized') {
    payment = await razorpay(`/payments/${paymentId}/capture`, { method: 'POST', body: { amount: paise, currency: 'INR' } })
  }
  if (payment.status !== 'captured') throw new Error(`Payment is ${payment.status}, not completed`)
  return payment
}
