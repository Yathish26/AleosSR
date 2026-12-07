import ApiError from '../utils/ApiError.js'
import { isValidWebhookSignature, isWebhookConfigured } from '../utils/razorpay.js'
import { settleOrderFromWebhook } from './merchant.controller.js'

// Events that mean a wallet order has been (or can be) paid. Razorpay may send several for one payment;
// the order is only credited once.
const PAYMENT_EVENTS = ['payment.authorized', 'payment.captured', 'order.paid']

// POST /webhooks/razorpay — called by Razorpay, not the website. Credits sign-up payments and recharges the page
// didn't get to confirm (closed tab, lost connection). Answering anything but 2xx makes Razorpay retry later.
export async function razorpayWebhook(req, res) {
  if (!isWebhookConfigured) throw new ApiError(503, 'Razorpay webhook is not configured')
  if (!isValidWebhookSignature(req.rawBody, req.get('x-razorpay-signature'))) {
    throw new ApiError(400, 'Invalid webhook signature')
  }

  const { event, payload } = req.body
  const payment = payload?.payment?.entity
  if (!PAYMENT_EVENTS.includes(event) || !payment?.order_id) {
    return res.json({ success: true, ignored: event })
  }

  try {
    const result = await settleOrderFromWebhook(payment.order_id, payment.id)
    console.log(`Razorpay webhook ${event} ${payment.id}: ${result}`)
  } catch (err) {
    console.error(`Razorpay webhook ${event} ${payment.id} failed: ${err.message}`)
    throw new ApiError(500, 'Could not process the payment yet') // Razorpay will retry
  }
  res.json({ success: true })
}
