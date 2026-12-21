import mongoose from 'mongoose'
import Member from '../models/Member.js'
import Merchant, {
  availablePoints,
  FSSAI_CATEGORIES,
  hasAvailablePoints,
  formatMerchantAddress,
  generateMerchantId,
  getMasterMerchant,
  MERCHANT_CATEGORIES,
} from '../models/Merchant.js'
import DiscountChange from '../models/DiscountChange.js'
import MerchantSignupDraft from '../models/MerchantSignupDraft.js'
import Redemption from '../models/Redemption.js'
import {
  getSettings,
  signupRechargeOptionsOf,
  withdrawalGstPercentOf,
  DEFAULT_CLAIM_MIN_POINTS,
  DEFAULT_CLAIM_DAILY_LIMIT,
} from '../models/Setting.js'
import Transaction from '../models/Transaction.js'
import WalletPayment from '../models/WalletPayment.js'
import WalletWithdrawal from '../models/WalletWithdrawal.js'
import ApiError from '../utils/ApiError.js'
import { escapeHtml, escapeRegex } from '../utils/html.js'
import { sendWhatsappPointsCredited } from '../utils/whatsapp.js'
import {
  buildInvoicePdf,
  invoiceLogo,
  invoiceNumber,
  invoiceSeller,
  istDate,
  splitGst,
} from '../utils/invoice.js'
import { isEmailConfigured, memberLoginLink, sendMail } from '../utils/mailer.js'
import {
  expirePoints,
  formatDMY,
  isPointsExpiryEnabled,
  pointsLotFields,
  unusePoints,
  usePoints,
} from '../utils/pointsExpiry.js'
import { signToken } from '../utils/token.js'
import PaymentOrder from '../models/PaymentOrder.js'
import {
  capturePayment,
  createOrder,
  isCheckoutConfigured,
  isValidPaymentSignature,
  razorpayKeyId,
} from '../utils/razorpay.js'
import { consumeOtp, issueOtp } from './auth.controller.js'
import { emailPayoutRequested } from './payout.controller.js'


// Wallet: merchants load points by paying ₹1 per point, plus 18% GST on top (no convenience fee).
// Sign-up and every recharge must be at least ₹1,000 (= 1,000 points); GST is 18% of the recharge amount
// (₹1,000 → ₹1,180, ₹2,500 → ₹2,950), kept to the paisa.
const MIN_RECHARGE = 1000
const GST_RATE = 0.18
const POINTS_PER_RUPEE = 1

const toPaise = (n) => Math.round(n * 100) / 100

// Works out what a recharge of `rechargeAmount` rupees costs and how many points it gives.
// { signupOptions: [...] } is the sign-up case: only the admin's sign-up amounts (Setting.signupRechargeOptions)
// are allowed. There is no onboarding fee — sign-up costs the same as a normal recharge.
function priceRecharge(rechargeAmount, { signupOptions = null } = {}) {
  const value = Number(rechargeAmount)
  if (signupOptions && !signupOptions.includes(value)) {
    throw new ApiError(400, `Choose a recharge of ${signupOptions.map((v) => `₹${v.toLocaleString('en-IN')}`).join(', ')}`)
  }
  if (!Number.isInteger(value) || value < MIN_RECHARGE) {
    throw new ApiError(400, `Recharge must be a whole amount of at least ₹${MIN_RECHARGE.toLocaleString('en-IN')}`)
  }
  const gst = toPaise(value * GST_RATE)
  return {
    rechargeAmount: value,
    convenienceFee: 0,
    gst,
    amount: toPaise(value + gst),
    points: value * POINTS_PER_RUPEE,
  }
}

const dummyReference = () => `DUMMY-${Date.now().toString(36).toUpperCase()}`

// The price fields a PaymentOrder carries over to its WalletPayment
const priceOf = ({ rechargeAmount, convenienceFee, gst, amount, points }) => ({
  rechargeAmount,
  convenienceFee,
  gst,
  amount,
  points,
})

// Sign-up form's business name and address (shop address, city, state, pincode), for the invoice's Bill To.
// Empty = not given.
function billingFromForm(body) {
  const clean = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max)
  const billingName = clean(body.businessName, 200)
  const billingAddress = formatMerchantAddress({
    address: clean(body.address, 300),
    city: clean(body.city, 100),
    state: clean(body.state, 60),
    pincode: clean(body.pincode, 6),
  })
  return { ...(billingName && { billingName }), ...(billingAddress && { billingAddress }) }
}

// Makes a Razorpay order for this price and remembers it. The page opens Razorpay Checkout with what's returned.
async function startCheckout({ kind, email, merchant, mobile, price, billing = {} }) {
  const _id = new mongoose.Types.ObjectId()
  let order
  try {
    order = await createOrder({
      amount: price.amount,
      receipt: String(_id),
      notes: { kind, email, points: String(price.points) },
    })
  } catch (err) {
    console.error(`Razorpay order for ${email} failed: ${err.message}`)
    throw new ApiError(502, `Could not start the payment: ${err.message}`)
  }
  await PaymentOrder.create({ _id, kind, email, merchant, ...price, ...billing, razorpayOrderId: order.id })
  return {
    keyId: razorpayKeyId,
    orderId: order.id,
    amount: order.amount, // paise
    currency: order.currency,
    name: 'ALEOS',
    description:
      kind === 'signup'
        ? `Sign-up wallet top-up · ${price.points.toLocaleString('en-IN')} points`
        : `Promotional credits · ${price.points.toLocaleString('en-IN')} points`,
    prefill: { email, ...(/^\d{10}$/.test(mobile || '') && { contact: mobile }) },
  }
}

// Checks what Razorpay Checkout handed back { razorpay_order_id, razorpay_payment_id, razorpay_signature } and
// makes sure the money is taken. `filter` ties the order to who's asking. Returns { order, claimed }: claimed is
// true for exactly one call per order — that call credits the points; any other gets the existing WalletPayment.
async function confirmCheckout(body, filter) {
  const orderId = String(body.razorpay_order_id || '')
  const paymentId = String(body.razorpay_payment_id || '')
  if (!isValidPaymentSignature({ orderId, paymentId, signature: body.razorpay_signature })) {
    throw new ApiError(400, 'Payment could not be verified. If money was taken, contact support with your payment id.')
  }
  const order = await PaymentOrder.findOne({ razorpayOrderId: orderId, ...filter })
  if (!order) throw new ApiError(404, 'Payment order not found')
  try {
    return await settleOrder(order, paymentId)
  } catch (err) {
    console.error(`Razorpay payment ${paymentId} for order ${orderId} not completed: ${err.message}`)
    throw new ApiError(402, `Payment not completed: ${err.message}`)
  }
}

// Makes sure Razorpay has the money for this order, then marks it paid. Both the page (after Checkout) and the
// webhook come through here; only one of them gets claimed = true, so the points can't be credited twice.
async function settleOrder(order, paymentId) {
  if (order.status === 'paid') return { order, claimed: false }
  await capturePayment({ paymentId, orderId: order.razorpayOrderId, amount: order.amount })
  const claimed = await PaymentOrder.findOneAndUpdate(
    { _id: order._id, status: 'created' },
    { status: 'paid', razorpayPaymentId: paymentId },
    { returnDocument: 'after' },
  )
  return claimed ? { order: claimed, claimed: true } : { order, claimed: false }
}

// Turns an order that was just claimed into its WalletPayment; for a recharge also adds the points to the wallet.
// If anything fails the credit is undone and the order reopened, so the next try (page or webhook) finishes it.
async function recordPaidOrder(order) {
  let updated = null
  try {
    if (order.kind === 'recharge') {
      updated = await Merchant.findByIdAndUpdate(
        order.merchant,
        { $inc: { walletBalance: order.points } },
        { returnDocument: 'after' },
      )
      if (!updated) throw new Error(`Merchant ${order.merchant} for order ${order.razorpayOrderId} not found`)
    }
    const payment = await WalletPayment.create({
      kind: order.kind,
      email: order.email,
      merchant: order.merchant, // empty for a sign-up until the registration uses it
      ...priceOf(order),
      billingName: order.billingName,
      billingAddress: order.billingAddress,
      walletBalanceAfter: updated?.walletBalance,
      mode: 'razorpay',
      reference: order.razorpayPaymentId,
      razorpayOrderId: order.razorpayOrderId,
    })
    await PaymentOrder.updateOne({ _id: order._id }, { walletPayment: payment._id })
    return { payment, walletBalance: updated?.walletBalance }
  } catch (err) {
    if (updated) await Merchant.updateOne({ _id: order.merchant }, { $inc: { walletBalance: -order.points } })
    await reopenOrder(order)
    throw err
  }
}

// Called by the Razorpay webhook (payment.authorized / payment.captured / order.paid). Finishes the order if the
// page didn't — e.g. the merchant paid and closed the tab. Returns what happened, for the log.
export async function settleOrderFromWebhook(orderId, paymentId) {
  const order = await PaymentOrder.findOne({ razorpayOrderId: orderId })
  if (!order) return 'not an ALEOS wallet order — ignored'
  const { order: settled, claimed } = await settleOrder(order, paymentId)
  if (!claimed) return 'already credited'
  const { payment } = await recordPaidOrder(settled)
  emailInvoice(payment) // nobody waits on the webhook's answer, so send in the background
  return `credited ${settled.points} points (${settled.kind}, ${settled.email})`
}

// The WalletPayment an already-confirmed order turned into
async function paymentForOrder(order) {
  const payment = await WalletPayment.findOne({ razorpayOrderId: order.razorpayOrderId })
  if (!payment) throw new ApiError(409, 'This payment is still being processed. Please refresh in a moment.')
  return payment
}

// A claim to send an invoice older than this is treated as abandoned (that server stopped mid-send)
const INVOICE_CLAIM_STALE_MS = 2 * 60 * 1000
// How long the page's request waits for another sender (e.g. the webhook) to finish the email
const INVOICE_WAIT_MS = 20 * 1000

// Makes sure the payer gets the tax invoice PDF for this payment, exactly once. Whoever calls this first (the page
// or the webhook) claims the payment and sends; a second caller waits for that result instead of sending again.
// If no one has sent it yet — e.g. the payment was recorded by a server running older code — this sends it.
// The result is saved on the payment (invoiceEmailedAt on success, invoiceEmailError on failure) so the page can
// show what really happened. A failed email never undoes the payment. Never throws.
// Pass the WalletPayment document; returns it with the latest invoice fields.
async function emailInvoice(payment) {
  try {
    if (payment.invoiceEmailedAt) return payment
    const claimed = await WalletPayment.findOneAndUpdate(
      {
        _id: payment._id,
        invoiceEmailedAt: { $exists: false },
        $or: [
          { invoiceEmailClaimedAt: { $exists: false } },
          { invoiceEmailClaimedAt: { $lt: new Date(Date.now() - INVOICE_CLAIM_STALE_MS) } },
        ],
      },
      { $set: { invoiceEmailClaimedAt: new Date() } },
      { returnDocument: 'after' },
    )
    if (claimed) return await sendInvoiceNow(claimed)

    // Someone else is sending it (or already did): wait for their result
    const until = Date.now() + INVOICE_WAIT_MS
    for (;;) {
      const latest = await WalletPayment.findById(payment._id)
      if (!latest || latest.invoiceEmailedAt || latest.invoiceEmailError || Date.now() > until) return latest || payment
      await new Promise((r) => setTimeout(r, 1000))
    }
  } catch (err) {
    console.error(`Invoice for payment ${payment._id}: ${err.message}`)
    return payment
  }
}

// The invoice's Bill To business: the merchant's saved details once registered (recharges), else what the sign-up
// form sent with the payment — read from the Razorpay order too, in case another server recorded the payment
// without copying them. null = only the email is shown.
async function billToFor(payment) {
  if (payment.merchant) {
    const m = await Merchant.findById(payment.merchant).select('businessName address city state pincode')
    if (m) return { name: m.businessName, address: formatMerchantAddress(m) }
  }
  let { billingName, billingAddress } = payment
  if (!billingName && !billingAddress && payment.razorpayOrderId) {
    const order = await PaymentOrder.findOne({ razorpayOrderId: payment.razorpayOrderId }).select('billingName billingAddress')
    ;({ billingName, billingAddress } = order || {})
  }
  return billingName || billingAddress ? { name: billingName, address: billingAddress } : null
}

// Builds the PDF and sends it now, then saves the result. Only called by whoever claimed the payment.
async function sendInvoiceNow(payment) {
  const number = invoiceNumber(payment)
  const rs = (n) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
  try {
    if (!isEmailConfigured) throw new Error('email sending is not set up (GMAIL_USER / GMAIL_APP_PASSWORD)')
    const billTo = await billToFor(payment)
    const pdf = await buildInvoicePdf(payment, { billTo })
    // ALEOS keeps a copy of every invoice: INVOICE_COPY_TO in .env, else the Gmail account that sends it
    const copyTo = process.env.INVOICE_COPY_TO?.trim() || process.env.GMAIL_USER?.trim()
    await sendMail({
      to: payment.email,
      bcc: copyTo && copyTo.toLowerCase() !== payment.email.toLowerCase() ? copyTo : undefined,
      subject: `Your ALEOS invoice ${number} — ${rs(payment.amount)} paid`,
      text: invoiceEmailText(payment, number, billTo),
      html: invoiceEmailHtml(payment, number, billTo),
      attachments: [
        { filename: `ALEOS-Invoice-${number}.pdf`, content: pdf, contentType: 'application/pdf' },
        // The logo at the top of the email (shown inline, not as a separate file)
        ...(invoiceLogo
          ? [{ filename: 'aleos-logo.png', content: invoiceLogo, contentType: 'image/png', cid: 'aleos-logo', contentDisposition: 'inline' }]
          : []),
      ],
    })
    payment.invoiceEmailedAt = new Date()
    payment.invoiceEmailError = undefined
    console.log(`Invoice ${number} emailed to ${payment.email}`)
  } catch (err) {
    payment.invoiceEmailError = String(err.message || err).slice(0, 300)
    console.error(`Invoice ${number} for ${payment.email} not emailed: ${payment.invoiceEmailError}`)
  }
  try {
    await WalletPayment.updateOne(
      { _id: payment._id },
      payment.invoiceEmailedAt
        ? { invoiceEmailedAt: payment.invoiceEmailedAt, $unset: { invoiceEmailError: 1 } }
        : // Failed: let the next try (e.g. paying again with the same email) claim it straight away
          { invoiceEmailError: payment.invoiceEmailError, $unset: { invoiceEmailClaimedAt: 1 } },
    )
  } catch (err) {
    console.error(`Invoice ${number}: could not save the email result: ${err.message}`)
  }
  return payment
}

// What the page shows about the invoice email: { status: 'emailed' | 'failed' | 'pending', email }
// 'pending' = another sender (the webhook) is still on it after the wait
const invoiceStatus = (payment) => ({
  status: payment.invoiceEmailedAt ? 'emailed' : payment.invoiceEmailError ? 'failed' : 'pending',
  email: payment.email,
})

const emailRupees = (n) =>
  `₹${(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// Plain-text version of the invoice email
export function invoiceEmailText(payment, number, billTo) {
  const s = invoiceSeller()
  const { cgst, sgst } = splitGst(payment.gst ?? 0)
  return [
    `TAX INVOICE ${number}`,
    `Date: ${istDate(payment.createdAt)} | Payment Ref: ${payment.reference}`,
    '',
    `FROM: ${s.name}, ${s.address.join(', ')}${s.gstin ? ` | GSTIN: ${s.gstin}` : ''} | ${s.email}`,
    `BILL TO: ${[billTo?.name, billTo?.address, payment.email].filter(Boolean).join(', ')}`,
    '',
    `ALEOS promotional credits: ${payment.points.toLocaleString('en-IN')} points x Rs. 1.00 = ${emailRupees(payment.rechargeAmount)}`,
    `CGST @ 9%: ${emailRupees(cgst)} | SGST @ 9%: ${emailRupees(sgst)}`,
    `Total paid: ${emailRupees(payment.amount)}`,
    '',
    'The invoice PDF is attached.',
  ].join('\n')
}

// The email itself looks like the invoice: logo, From / Bill To, the line item and CGST + SGST totals.
// The same invoice is attached as a PDF.
export function invoiceEmailHtml(payment, number, billTo) {
  const s = invoiceSeller()
  const { cgst, sgst } = splitGst(payment.gst ?? 0)
  const esc = escapeHtml
  const muted = 'color:#64748b;font-size:11px;font-weight:700;letter-spacing:.5px'
  const small = 'font-size:12px;color:#334155;line-height:1.5'
  const row = (label, value) =>
    `<tr><td style="padding:4px 0;text-align:right;color:#334155;font-size:13px">${label}</td>` +
    `<td style="padding:4px 0 4px 24px;text-align:right;color:#334155;font-size:13px;white-space:nowrap">${value}</td></tr>`
  return `
<div style="background:#f1f5f9;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#0f172a">
<div style="max-width:620px;margin:0 auto;background:#ffffff;border-radius:12px;padding:28px">
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr>
      <td style="vertical-align:top">${
        invoiceLogo
          ? '<img src="cid:aleos-logo" alt="ALEOS" width="150" style="display:block;width:150px;height:auto" />'
          : `<div style="font-size:24px;font-weight:800;color:#061e52">${esc(s.name)}</div>`
      }</td>
      <td style="vertical-align:top;text-align:right">
        <div style="font-size:18px;font-weight:800">TAX INVOICE</div>
        <div style="${small};margin-top:6px">Invoice No: ${esc(number)}<br />Date: ${esc(istDate(payment.createdAt))}<br />Payment Ref: ${esc(payment.reference)}</div>
      </td>
    </tr>
  </table>
  <div style="border-top:1px solid #e2e8f0;margin:18px 0 14px"></div>
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse">
    <tr>
      <td style="vertical-align:top;width:50%;padding-right:12px">
        <div style="${muted}">FROM</div>
        <div style="font-size:14px;font-weight:700;margin:3px 0">${esc(s.name)}</div>
        <div style="${small}">${s.address.map(esc).join('<br />')}${s.gstin ? `<br />GSTIN: ${esc(s.gstin)}` : ''}${
          s.email ? `<br />Email: ${esc(s.email)}` : ''
        }</div>
      </td>
      <td style="vertical-align:top;width:50%;padding-left:12px">
        <div style="${muted}">BILL TO</div>
        ${billTo?.name ? `<div style="font-size:14px;font-weight:700;margin:3px 0">${esc(billTo.name)}</div>` : ''}
        <div style="${small}">${billTo?.address ? `${esc(billTo.address)}<br />` : ''}Email: ${esc(payment.email)}</div>
      </td>
    </tr>
  </table>
  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:20px">
    <tr style="background:#f1f5f9">
      <td style="padding:9px 10px;font-size:13px;font-weight:700;color:#334155">Description</td>
      <td style="padding:9px 10px;font-size:13px;font-weight:700;color:#334155;text-align:right">Points</td>
      <td style="padding:9px 10px;font-size:13px;font-weight:700;color:#334155;text-align:right">Rate</td>
      <td style="padding:9px 10px;font-size:13px;font-weight:700;color:#334155;text-align:right">Amount</td>
    </tr>
    <tr>
      <td style="padding:10px;font-size:13px;border-bottom:1px solid #e2e8f0">ALEOS promotional credits</td>
      <td style="padding:10px;font-size:13px;border-bottom:1px solid #e2e8f0;text-align:right">${payment.points.toLocaleString('en-IN')}</td>
      <td style="padding:10px;font-size:13px;border-bottom:1px solid #e2e8f0;text-align:right;white-space:nowrap">${emailRupees(
        payment.rechargeAmount / (payment.points || 1),
      )}</td>
      <td style="padding:10px;font-size:13px;border-bottom:1px solid #e2e8f0;text-align:right;white-space:nowrap">${emailRupees(
        payment.rechargeAmount,
      )}</td>
    </tr>
  </table>
  <table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:12px 0 0 auto">
    ${row('Taxable value', emailRupees(payment.rechargeAmount))}
    ${row('CGST @ 9%', emailRupees(cgst))}
    ${row('SGST @ 9%', emailRupees(sgst))}
    ${payment.convenienceFee ? row('Convenience fee', emailRupees(payment.convenienceFee)) : ''}
    <tr><td colspan="2" style="padding-top:8px"></td></tr>
    <tr style="background:#061e52">
      <td style="padding:10px 0 10px 16px;text-align:right;color:#ffffff;font-size:15px;font-weight:700">Total paid</td>
      <td style="padding:10px 16px 10px 24px;text-align:right;color:#ffffff;font-size:15px;font-weight:700;white-space:nowrap">${emailRupees(
        payment.amount,
      )}</td>
    </tr>
  </table>
  <p style="margin:22px 0 0;font-size:12px;color:#64748b">${payment.points.toLocaleString(
    'en-IN',
  )} promotional credit points (1 point per ₹1 of taxable value). The same invoice is attached as a PDF. This is a computer-generated invoice and needs no signature.</p>
</div>
</div>`
}

// Puts an order back to unpaid when recording it failed, so verifying again can finish the job
const reopenOrder = (order) =>
  PaymentOrder.updateOne({ _id: order._id }, { status: 'created', $unset: { razorpayPaymentId: 1 } })

// Withdrawals (reimbursement claims): 1 point = ₹1 to the merchant's bank. The admin sets the smallest claim and
// how many points a merchant can claim per day (Indian time) in Settings.
const RUPEES_PER_POINT_WITHDRAWN = 1
const claimLimitsOf = (settings) => ({
  minPoints: settings?.claimMinPoints ?? DEFAULT_CLAIM_MIN_POINTS,
  dailyLimit: settings?.claimDailyLimit ?? DEFAULT_CLAIM_DAILY_LIMIT,
})
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000

// When today started in India (midnight IST), as a real Date
function startOfTodayIST() {
  const nowInIST = new Date(Date.now() + IST_OFFSET_MS)
  nowInIST.setUTCHours(0, 0, 0, 0)
  return new Date(nowInIST.getTime() - IST_OFFSET_MS)
}

// Points claimed today (IST) — pending and settled requests count; rejected ones don't
async function pointsWithdrawnToday(merchantId) {
  const [row] = await WalletWithdrawal.aggregate([
    {
      $match: {
        merchant: new mongoose.Types.ObjectId(String(merchantId)),
        createdAt: { $gte: startOfTodayIST() },
        status: { $ne: 'rejected' },
      },
    },
    { $group: { _id: null, points: { $sum: '$points' } } },
  ])
  return row?.points || 0
}

// GET /merchants/categories — also sends the sign-up recharge choices the admin has set
export async function getCategories(req, res) {
  res.json({
    success: true,
    categories: MERCHANT_CATEGORIES,
    fssaiCategories: FSSAI_CATEGORIES,
    signupRechargeOptions: signupRechargeOptionsOf(await getSettings()),
  })
}

// POST /merchants/signup-payment  { email, otp, rechargeAmount?, mobile?, businessName?, address?, city?, state?, pincode? }
// — one of the admin's sign-up options (default: the lowest), plus 18% GST. Business name / address go on the
// invoice's Bill To.
// Razorpay (PAYMENT_MODE=razorpay): answers { checkout } for the page to open Razorpay Checkout, then the page
// calls /merchants/signup-payment/verify. DUMMY mode: records the payment as paid straight away -> { payment }.
// Either way, an earlier paid-but-unused sign-up payment for this email is returned as { payment } instead.
export async function paySignupFee(req, res) {
  const email = String(req.body.email || '').trim().toLowerCase()
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ApiError(400, 'Please enter a valid email')
  if (await Merchant.exists({ email })) throw new ApiError(409, 'A business is already registered with this email')
  await consumeOtp(email, req.body.otp, 'merchant', { keep: true })

  const billing = billingFromForm(req.body)

  // Already paid and not yet used — reuse it rather than charge again
  const existing = await WalletPayment.findOne({ kind: 'signup', email, merchant: { $exists: false } })
  if (existing) {
    // Fill in the Bill To if it was paid before the form sent it (only matters if the invoice hasn't gone out)
    if (!existing.invoiceEmailedAt && !existing.billingName && !existing.billingAddress && Object.keys(billing).length) {
      Object.assign(existing, billing)
      await WalletPayment.updateOne({ _id: existing._id }, billing)
    }
    // Its invoice never went out (or failed): send it now
    const payment = await emailInvoice(existing)
    return res.json({ success: true, payment, invoice: invoiceStatus(payment) })
  }

  const signupOptions = signupRechargeOptionsOf(await getSettings())
  const price = priceRecharge(req.body.rechargeAmount ?? signupOptions[0], { signupOptions })

  if (isCheckoutConfigured) {
    const checkout = await startCheckout({
      kind: 'signup',
      email,
      mobile: String(req.body.mobile || '').trim(),
      price,
      billing,
    })
    return res.json({ success: true, checkout })
  }

  const created = await WalletPayment.create({
    kind: 'signup',
    email,
    ...price,
    ...billing,
    mode: 'dummy',
    reference: dummyReference(),
  })
  const payment = await emailInvoice(created)
  res.status(201).json({ success: true, payment, invoice: invoiceStatus(payment) })
}

// POST /merchants/signup-payment/verify  { email, razorpay_order_id, razorpay_payment_id, razorpay_signature }
// -> { payment }: the sign-up payment to send with /merchants/register
export async function verifySignupPayment(req, res) {
  if (!isCheckoutConfigured) throw new ApiError(400, 'Online payments are not switched on')
  const email = String(req.body.email || '').trim().toLowerCase()
  const { order, claimed } = await confirmCheckout(req.body, { kind: 'signup', email })
  // Confirmed elsewhere first (e.g. the webhook): still make sure its invoice goes out
  if (!claimed) {
    const payment = await emailInvoice(await paymentForOrder(order))
    return res.json({ success: true, payment, invoice: invoiceStatus(payment) })
  }

  const payment = await emailInvoice((await recordPaidOrder(order)).payment)
  res.status(201).json({ success: true, payment, invoice: invoiceStatus(payment) })
}

// POST /merchants/me/wallet/recharge  { rechargeAmount }  — at least ₹1,000.
// Razorpay: answers { checkout }, then the page calls /merchants/me/wallet/recharge/verify.
// DUMMY mode: credits the points straight away -> { payment, walletBalance }.
export async function rechargeWallet(req, res) {
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  if (merchant.status !== 'approved') throw new ApiError(403, 'Your merchant account is not approved')

  const price = priceRecharge(req.body.rechargeAmount)

  if (isCheckoutConfigured) {
    const checkout = await startCheckout({
      kind: 'recharge',
      email: merchant.email,
      merchant: merchant._id,
      mobile: merchant.mobile,
      price,
    })
    return res.json({ success: true, checkout })
  }

  const updated = await Merchant.findByIdAndUpdate(merchant._id, { $inc: { walletBalance: price.points } }, { returnDocument: 'after' })
  const created = await WalletPayment.create({
    kind: 'recharge',
    email: merchant.email,
    merchant: merchant._id,
    ...price,
    walletBalanceAfter: updated.walletBalance,
    mode: 'dummy',
    reference: dummyReference(),
  })
  const payment = await emailInvoice(created)
  res.status(201).json({ success: true, payment, walletBalance: updated.walletBalance, invoice: invoiceStatus(payment) })
}

// POST /merchants/me/wallet/recharge/verify  { razorpay_order_id, razorpay_payment_id, razorpay_signature }
// -> { payment, walletBalance }
export async function verifyRecharge(req, res) {
  if (!isCheckoutConfigured) throw new ApiError(400, 'Online payments are not switched on')
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')

  // No approval check here: if the money was taken, the points are always credited
  const { order, claimed } = await confirmCheckout(req.body, { kind: 'recharge', merchant: merchant._id })
  // Confirmed elsewhere first (e.g. the webhook): still make sure its invoice goes out
  if (!claimed) {
    const payment = await emailInvoice(await paymentForOrder(order))
    const { walletBalance } = await Merchant.findById(merchant._id).select('walletBalance')
    return res.json({ success: true, payment, walletBalance, invoice: invoiceStatus(payment) })
  }

  const recorded = await recordPaidOrder(order)
  const payment = await emailInvoice(recorded.payment)
  res.status(201).json({ success: true, payment, walletBalance: recorded.walletBalance, invoice: invoiceStatus(payment) })
}

// POST /merchants/me/wallet/withdraw  { points } — claim marketing reimbursement: asks to cash points out to the
// merchant's bank. Creates a pending request and holds the points; nothing leaves the wallet until the admin
// settles it from Payouts (see payout.controller.js).
export async function withdrawPoints(req, res) {
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  if (merchant.status !== 'approved') throw new ApiError(403, 'Your merchant account is not approved')
  if (!merchant.accountNumber || !merchant.ifsc) {
    throw new ApiError(400, 'Please add your bank account details before claiming.', 'BANK_REQUIRED')
  }

  const points = Number(req.body.points)
  if (!Number.isInteger(points) || points < 1) throw new ApiError(400, 'Enter a whole number of points to claim')

  const settings = await getSettings()
  const { minPoints, dailyLimit } = claimLimitsOf(settings)
  const n = (v) => v.toLocaleString('en-IN')
  if (points < minPoints) throw new ApiError(400, `The minimum claim is ${n(minPoints)} points`)
  const usedToday = await pointsWithdrawnToday(merchant._id)
  const leftToday = Math.max(0, dailyLimit - usedToday)
  if (points > leftToday) {
    throw new ApiError(
      400,
      leftToday === 0
        ? `You've reached today's claim limit of ${n(dailyLimit)} points. Try again tomorrow.`
        : leftToday < minPoints
          ? `You can claim only ${n(leftToday)} more points today (daily limit ${n(dailyLimit)}), less than the ${n(minPoints)}-point minimum. Try again tomorrow.`
          : `You can claim ${n(leftToday)} more points today (daily limit ${n(dailyLimit)}).`,
    )
  }

  // Hold the points only if they're available, in one step, so two quick submits can't over-claim the wallet
  const updated = await Merchant.findOneAndUpdate(
    { _id: merchant._id, ...hasAvailablePoints(points) },
    { $inc: { walletOnHold: points } },
    { returnDocument: 'after' },
  )
  if (!updated) {
    throw new ApiError(400, `Not enough points: you have ${availablePoints(merchant).toLocaleString('en-IN')} pts available`)
  }

  // Admin-set fee %, plus GST on that fee if switched on, kept to the paisa:
  // 10,000 points at 5% fee and 18% GST → ₹500 fee + ₹90 GST, ₹9,410 to the bank
  const { withdrawalFeePercent: feePercent = 0 } = settings
  const gstPercent = withdrawalGstPercentOf(settings)
  const gross = points * RUPEES_PER_POINT_WITHDRAWN
  const fee = Math.round(gross * feePercent) / 100
  const gst = Math.round(fee * gstPercent) / 100

  let withdrawal
  try {
    withdrawal = await WalletWithdrawal.create({
      merchant: merchant._id,
      points,
      feePercent,
      fee,
      gstPercent,
      gst,
      amount: Math.round((gross - fee - gst) * 100) / 100,
      bankName: merchant.bankName,
      ifsc: merchant.ifsc,
      accountLast4: merchant.accountNumber.slice(-4),
      accountHolderName: merchant.accountHolderName,
      accountNumber: merchant.accountNumber,
      status: 'pending',
    })
  } catch (err) {
    await Merchant.updateOne({ _id: merchant._id }, { $inc: { walletOnHold: -points } }) // release the hold
    throw err
  }

  // Tell the merchant it's in, and ALEOS that there's a payout to review. Failures are only logged.
  await emailPayoutRequested(updated, withdrawal)

  res.status(201).json({
    success: true,
    withdrawal,
    walletBalance: updated.walletBalance,
    walletOnHold: updated.walletOnHold,
    withdrawnToday: usedToday + points,
    minClaim: minPoints,
    dailyLimit,
    feePercent,
    gstPercent,
  })
}

// GET /merchants/me/wallet/withdrawals — newest first, plus how much of today's limit is used and the current fee %
export async function getMyWithdrawals(req, res) {
  const [withdrawals, withdrawnToday, settings, merchant] = await Promise.all([
    WalletWithdrawal.find({ merchant: req.user.id }).select('-accountNumber').sort({ createdAt: -1 }),
    pointsWithdrawnToday(req.user.id),
    getSettings(),
    Merchant.findById(req.user.id).select('walletBalance walletOnHold'),
  ])
  res.json({
    success: true,
    withdrawals,
    walletBalance: merchant?.walletBalance ?? 0,
    walletOnHold: merchant?.walletOnHold ?? 0,
    withdrawnToday,
    minClaim: claimLimitsOf(settings).minPoints,
    dailyLimit: claimLimitsOf(settings).dailyLimit,
    feePercent: settings.withdrawalFeePercent ?? 0,
    gstPercent: withdrawalGstPercentOf(settings), // GST on the fee; 0 when switched off
  })
}

// GET /merchants/me/wallet/payments — sign-up payment and recharges, newest first
export async function getMyWalletPayments(req, res) {
  const payments = await WalletPayment.find({ merchant: req.user.id }).sort({ createdAt: -1 })
  res.json({ success: true, count: payments.length, payments })
}

// POST /merchants/register
//   { businessName, ownerName, category, email, mobile, address, city, state, pincode, googleBusinessLink?,
//     tradeLicense?, fssaiNumber?, aadhaarNumber?, panNumber?, password, signupPaymentId, otp }
// No bank details here: the merchant adds them from the dashboard when claiming reimbursement (PATCH /merchants/me/bank).
export async function registerMerchant(req, res) {
  const { businessName, ownerName, category, mobile, address, city, tradeLicense } = req.body
  // Required for new sign-ups (the invoice and GST need them); the model keeps them optional for older merchants
  const state = String(req.body.state || '').trim()
  const pincode = String(req.body.pincode || '').trim()
  if (!state) throw new ApiError(400, 'Please choose your state')
  if (!/^[1-9]\d{5}$/.test(pincode)) throw new ApiError(400, 'Please enter a valid 6-digit pincode')
  const email = String(req.body.email || '').trim().toLowerCase()
  // Empty string means "not provided" — store nothing rather than fail URL validation
  const googleBusinessLink = req.body.googleBusinessLink || undefined
  // Optional, and only kept for food businesses; empty = not provided
  const fssaiNumber = FSSAI_CATEGORIES.includes(category) ? String(req.body.fssaiNumber || '').trim() || undefined : undefined
  // Reward % chosen at sign-up; not sent (older pages) = the usual 10%. Free here — only later changes cost points.
  const discountPercent =
    req.body.discountPercent === undefined || String(req.body.discountPercent).trim() === ''
      ? 10
      : parseDiscountPercent(req.body.discountPercent)

  if (email && (await Merchant.exists({ email }))) {
    throw new ApiError(409, 'A business is already registered with this email')
  }
  if (mobile && (await Merchant.exists({ mobile }))) {
    throw new ApiError(409, 'A business is already registered with this mobile number')
  }

  const payment = mongoose.isValidObjectId(req.body.signupPaymentId)
    ? await WalletPayment.findOne({ _id: req.body.signupPaymentId, kind: 'signup', email, merchant: { $exists: false } })
    : null
  if (!payment) throw new ApiError(400, 'Please complete the sign-up payment before submitting')

  // Check the form is valid before using up the OTP, so a typo doesn't force a new code
  const merchant = new Merchant({
    businessName,
    ownerName,
    category,
    email,
    mobile,
    address,
    city,
    state,
    pincode,
    googleBusinessLink,
    discountPercent,
    tradeLicense: String(tradeLicense || '').trim() || undefined, // optional
    fssaiNumber,
    // Optional; empty = not provided. Spaces in Aadhaar ("1234 5678 9012") are ignored.
    aadhaarNumber: String(req.body.aadhaarNumber || '').replace(/\s+/g, '') || undefined,
    panNumber: String(req.body.panNumber || '').trim().toUpperCase() || undefined,
    walletBalance: payment.points,
    signupPayment: payment._id,
  })
  // Login password (required for new sign-ups); checked before the OTP is used up so a weak one doesn't cost
  // the merchant a new code
  if (!req.body.password) throw new ApiError(400, 'Please create a password for your merchant login')
  await merchant.setPassword(req.body.password)
  await merchant.validate()
  await consumeOtp(email, req.body.otp, 'merchant')
  // Retry with a fresh ID on the (very unlikely) chance the random one is already taken
  for (let attempt = 0; ; attempt++) {
    merchant.merchantId = generateMerchantId()
    try {
      await merchant.save()
      break
    } catch (err) {
      if (err.code !== 11000 || !err.keyValue?.merchantId || attempt >= 4) throw err
    }
  }
  payment.merchant = merchant._id
  payment.walletBalanceAfter = payment.points
  await payment.save()
  // Sign-up finished: the saved progress isn't needed any more
  await MerchantSignupDraft.deleteOne({ email }).catch((err) => console.error(`Sign-up draft for ${email}: ${err.message}`))
  res.status(201).json({
    success: true,
    message: 'Application received. Our team will review it and contact you.',
    merchant,
  })
}

// GET /merchants/me
export async function getMyMerchant(req, res) {
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  res.json({ success: true, merchant })
}

// Reads a discount % from the request: more than 0, at most 100, up to 2 decimals
function parseDiscountPercent(value) {
  const percent = Number(value)
  if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
    throw new ApiError(400, 'Discount must be more than 0% and at most 100%')
  }
  return Math.round(percent * 100) / 100
}

// Points taken from the merchant's wallet each time they change their discount %
export const DISCOUNT_CHANGE_FEE = 100

// PATCH /merchants/me  { discountPercent } — each change costs DISCOUNT_CHANGE_FEE points from the wallet
export async function updateMyMerchant(req, res) {
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  const fromPercent = merchant.discountPercent ?? 10
  const toPercent = parseDiscountPercent(req.body.discountPercent)
  // Same % as now: nothing changes, so nothing is charged
  if (toPercent === fromPercent) return res.json({ success: true, merchant, feeCharged: 0 })

  // Points held for a payout request can't pay the fee
  const notEnough = (m) =>
    new ApiError(
      400,
      `Changing your discount costs ${DISCOUNT_CHANGE_FEE} pts, you have ${availablePoints(m)} pts available. Please recharge.`,
    )
  if (availablePoints(merchant) < DISCOUNT_CHANGE_FEE) throw notEnough(merchant)

  // Take the fee and set the new % in one step, only if the points are there, so quick repeat saves can't overspend
  const updated = await Merchant.findOneAndUpdate(
    { _id: merchant._id, ...hasAvailablePoints(DISCOUNT_CHANGE_FEE) },
    { $inc: { walletBalance: -DISCOUNT_CHANGE_FEE }, $set: { discountPercent: toPercent } },
    { returnDocument: 'after' },
  )
  if (!updated) throw notEnough(await Merchant.findById(merchant._id).select('walletBalance walletOnHold'))

  try {
    await DiscountChange.create({
      merchant: merchant._id,
      fromPercent,
      toPercent,
      points: DISCOUNT_CHANGE_FEE,
      walletBalanceAfter: updated.walletBalance,
    })
  } catch (err) {
    // Couldn't record it: put the points and the old % back
    await Merchant.updateOne(
      { _id: merchant._id },
      { $inc: { walletBalance: DISCOUNT_CHANGE_FEE }, $set: { discountPercent: fromPercent } },
    )
    throw err
  }
  res.json({ success: true, merchant: updated, feeCharged: DISCOUNT_CHANGE_FEE })
}

// Turns what the merchant typed into a full https link to their page, or '' to remove it. Accepts a full link,
// one without https:// ("instagram.com/myshop"), or just the handle ("@myshop" / "myshop").
function socialLink(value, { label, hosts, base }) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  if (raw.length > 300) throw new ApiError(400, `${label} link is too long`)
  const handle = raw.replace(/^@/, '')
  if (/^[\w.]+$/.test(handle) && !hosts.some((h) => handle.toLowerCase().startsWith(h))) return `${base}/${handle}`
  let url
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`)
  } catch {
    throw new ApiError(400, `Please enter a valid ${label} link`)
  }
  const host = url.hostname.toLowerCase().replace(/^(www|m)\./, '')
  if (!hosts.includes(host) || url.pathname.replace(/\/+$/, '') === '') {
    throw new ApiError(400, `Please enter your ${label} page link, e.g. ${base}/yourshop`)
  }
  url.protocol = 'https:'
  return url.toString()
}

// PATCH /merchants/me/socials  { facebookUrl, instagramUrl } — both optional, empty removes it. Free to change.
export async function updateMySocials(req, res) {
  const facebookUrl = socialLink(req.body.facebookUrl, {
    label: 'Facebook',
    hosts: ['facebook.com', 'fb.com'],
    base: 'https://www.facebook.com',
  })
  const instagramUrl = socialLink(req.body.instagramUrl, {
    label: 'Instagram',
    hosts: ['instagram.com'],
    base: 'https://www.instagram.com',
  })
  const $set = {}
  const $unset = {}
  for (const [key, val] of Object.entries({ facebookUrl, instagramUrl })) {
    if (val) $set[key] = val
    else $unset[key] = 1
  }
  const merchant = await Merchant.findByIdAndUpdate(
    req.user.id,
    { ...(Object.keys($set).length && { $set }), ...(Object.keys($unset).length && { $unset }) },
    { returnDocument: 'after', runValidators: true },
  )
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  res.json({ success: true, merchant })
}

// PATCH /merchants/me/bank  { bankName, accountHolderName, ifsc, accountNumber } — the account marketing
// reimbursement claims are paid to. Not asked at sign-up: added (or changed) here before the first claim.
// Each claim keeps a copy of the account it was made with, so changing it later doesn't move a pending payout.
export async function updateMyBank(req, res) {
  const bankName = String(req.body.bankName || '').trim()
  const accountHolderName = String(req.body.accountHolderName || '').trim()
  const ifsc = String(req.body.ifsc || '').trim().toUpperCase()
  const accountNumber = String(req.body.accountNumber || '').replace(/\s+/g, '')
  if (!bankName) throw new ApiError(400, 'Please select your bank')
  if (!accountHolderName) throw new ApiError(400, 'Please enter the account holder name')
  if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) throw new ApiError(400, 'Please enter a valid 11-character IFSC code')
  if (!/^\d{9,18}$/.test(accountNumber)) throw new ApiError(400, 'Account number must be 9 to 18 digits')

  const merchant = await Merchant.findByIdAndUpdate(
    req.user.id,
    { $set: { bankName, accountHolderName, ifsc, accountNumber } },
    { returnDocument: 'after', runValidators: true },
  )
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  res.json({ success: true, merchant })
}

// GET /merchants/me/transactions
export async function getMyMerchantTransactions(req, res) {
  const transactions = await Transaction.find({ merchant: req.user.id })
    .populate('member', 'name email mobile')
    .sort({ date: -1 })
  res.json({ success: true, count: transactions.length, transactions })
}

// POST /merchants/me/transactions  { mobile, purchaseAmount, email? } — points are worked out on the server
// (bill × the merchant's discount %) and taken from the merchant's wallet points.
// The customer is found by mobile number. A number no member has yet gets an account made on the spot from the
// number alone (or with the email, if one is sent) — no code needed: the merchant is adding them in person — and
// the points go straight in. The customer logs in later with a WhatsApp OTP.
// { email, purchaseAmount } without a mobile still works the old way, by email.
// The customer gets a "points added" WhatsApp message (with a mobile) and email (with an email).
export async function issuePoints(req, res) {
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  // The login token outlives an admin moving the merchant back to pending/rejected
  if (merchant.status !== 'approved') throw new ApiError(403, 'Your merchant account is not approved')

  const byMobile = req.body.mobile !== undefined
  const mobile = byMobile ? String(req.body.mobile).trim() : undefined
  if (byMobile && !/^\d{10}$/.test(mobile)) throw new ApiError(400, 'Please enter a valid 10-digit mobile number')
  const rawEmail = String(req.body.email || '').trim().toLowerCase()
  if ((!byMobile || rawEmail) && !/^\S+@\S+\.\S+$/.test(rawEmail)) {
    throw new ApiError(400, 'Please enter a valid email address')
  }
  const amount = Number(req.body.purchaseAmount)
  if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'Purchase amount must be more than 0')

  const discountPercent = merchant.discountPercent ?? 10
  const points = Math.floor((amount * discountPercent) / 100)
  if (points < 1) throw new ApiError(400, `At ${discountPercent}% this bill earns less than 1 point`)
  // Check before emailing a code — the real check happens when the points are taken below.
  // Points held for a payout request don't count.
  const notEnoughToGive = (m) =>
    new ApiError(
      400,
      `Not enough points in your wallet: this needs ${points} pts, you have ${availablePoints(m)} pts available` +
        `${m.walletOnHold ? ` (${m.walletOnHold} pts on hold for a payout request)` : ''}. Please recharge.`,
    )
  if (availablePoints(merchant) < points) throw notEnoughToGive(merchant)

  let member = byMobile ? await Member.findOne({ mobile }) : await Member.findOne({ email: rawEmail })
  let isNewMember = false
  if (!member) {
    // New customer: their account is made right here — from the mobile number alone if no email was given.
    // They log in with a WhatsApp OTP and can add an email and password later from their profile.
    const sameEmail = byMobile && rawEmail && (await Member.findOne({ email: rawEmail }))
    if (sameEmail) {
      // Already a member by email: link this number to them, unless they registered a different one
      if (sameEmail.mobile && sameEmail.mobile !== mobile) {
        throw new ApiError(
          409,
          `This email is already registered with another mobile number (+91 ******${sameEmail.mobile.slice(-4)})`,
        )
      }
      sameEmail.mobile = mobile
      member = await sameEmail.save()
    } else {
      try {
        // The merchant brought this member in, so it counts as the merchant's referral
        member = await Member.create({
          ...(rawEmail && { email: rawEmail }),
          ...(byMobile && { mobile }),
          createdByMerchant: merchant._id,
          referredBy: merchant.merchantId,
        })
        isNewMember = true
      } catch (err) {
        // Joined at the same moment some other way — just use that account
        if (err.code !== 11000) throw err
        member = await Member.findOne(byMobile ? { mobile } : { email: rawEmail })
        if (!member) throw err
      }
    }
  }
  const email = member.email

  // Take the points only if they're available (not held), in one step, so two quick submits can't overspend
  const updated = await Merchant.findOneAndUpdate(
    { _id: merchant._id, ...hasAvailablePoints(points) },
    { $inc: { walletBalance: -points } },
    { returnDocument: 'after' },
  )
  if (!updated) throw notEnoughToGive((await Merchant.findById(merchant._id).select('walletBalance walletOnHold')) || merchant)

  // Split the points: 70% member, 10% whoever referred them, 20% ALEOS (30% to ALEOS if no one referred them)
  const [referrer, master] = await Promise.all([findReferrer(member), getMasterMerchant()])
  const split = splitPoints(points, Boolean(referrer))

  let transaction
  try {
    transaction = await Transaction.create({
      member: member._id,
      merchant: merchant._id,
      shopName: merchant.businessName,
      purchaseAmount: amount,
      pointsEarned: split.member,
      totalPoints: points,
      referrerPoints: split.referrer,
      masterPoints: split.master,
      referrerCode: referrer?.code,
      referrerMember: referrer?.member?._id,
      referrerMerchant: referrer?.merchant?._id,
      discountPercent,
      walletDebit: points,
      walletBalanceAfter: updated.walletBalance,
      ...pointsLotFields(split.member), // the member's points are valid for 60 days from today
    })
  } catch (err) {
    await Merchant.updateOne({ _id: merchant._id }, { $inc: { walletBalance: points } }) // give the points back
    throw err
  }

  const credited = await Member.findByIdAndUpdate(
    member._id,
    { $inc: { totalPoints: split.member, totalSpent: amount } },
    { returnDocument: 'after' },
  )
  await creditReferrerAndMaster({ transaction, referrer, master, split, member, merchant })

  // Tell the customer by email, when they have one. A failed email is logged but doesn't undo the points.
  if (email) {
    const emailArgs = {
      merchant,
      points: split.member,
      amount,
      totalPoints: credited.totalPoints,
      isNewMember,
      validUntil: isPointsExpiryEnabled() ? transaction.expiresAt : null,
    }
    try {
      await sendMail({
        to: email,
        subject: `You earned ${split.member} ALEOS points at ${merchant.businessName}`,
        text: pointsEmailText(emailArgs),
        html: pointsEmailHtml(emailArgs),
      })
    } catch (err) {
      console.error(`Points email to ${email} failed: ${err.message}`)
    }
  }
  // And on WhatsApp (points_credited template) when we have their number — also only logged if it fails
  if (credited.mobile) {
    try {
      await sendWhatsappPointsCredited(credited.mobile, {
        shop: merchant.businessName,
        amount,
        points: split.member,
        balance: credited.totalPoints,
      })
    } catch (err) {
      console.error(`Points WhatsApp to ${credited.mobile} failed: ${err.message}`)
    }
  }

  await transaction.populate([
    { path: 'member', select: 'name email mobile' },
    { path: 'referrerMember', select: 'name email' },
    { path: 'referrerMerchant', select: 'businessName merchantId' },
  ])
  // The merchant's own wallet may have changed again if they referred this member or are the master account
  const { walletBalance } = await Merchant.findById(merchant._id).select('walletBalance')
  res.status(201).json({ success: true, transaction, walletBalance, newMember: isNewMember })
}

// Shares of every bill's points
const MEMBER_SHARE = 0.7
const REFERRER_SHARE = 0.1

// 70 / 10 / 20 in whole points; ALEOS takes the referrer's share when there's no referrer, and any remainder
// from rounding, so the three always add up to `total`
function splitPoints(total, hasReferrer) {
  const member = Math.floor(total * MEMBER_SHARE)
  const referrer = hasReferrer ? Math.floor(total * REFERRER_SHARE) : 0
  return { member, referrer, master: total - member - referrer }
}

// Who referred this member: { code, member } for a member's code, { code, merchant } for a shop's Merchant ID,
// or null when there's no referrer, the code is ALEOS's own, or the referrer no longer exists
async function findReferrer(member) {
  const code = member.referredBy
  if (!code) return null
  const referringMember = await Member.findOne({ referralCode: code, _id: { $ne: member._id } })
  if (referringMember) return { code, member: referringMember }
  const referringMerchant = await Merchant.findOne({ merchantId: code })
  if (referringMerchant && !referringMerchant.isMaster) return { code, merchant: referringMerchant }
  return null
}

// Pays the referrer's and ALEOS's shares of a bill. Errors are logged, not thrown: the member already has their
// points, and the bill's own record shows what each side should have received.
async function creditReferrerAndMaster({ transaction, referrer, master, split, member, merchant }) {
  try {
    if (referrer?.member && split.referrer > 0) {
      await Member.updateOne({ _id: referrer.member._id }, { $inc: { totalPoints: split.referrer } })
      // Shows up in the referrer's own points list as a referral bonus
      await Transaction.create({
        member: referrer.member._id,
        kind: 'referral',
        shopName: merchant.businessName,
        purchaseAmount: 0,
        pointsEarned: split.referrer,
        sourceTransaction: transaction._id,
        ...pointsLotFields(split.referrer), // also valid for 60 days
      })
    } else if (referrer?.merchant && split.referrer > 0) {
      await Merchant.updateOne({ _id: referrer.merchant._id }, { $inc: { walletBalance: split.referrer } })
    }
    if (split.master > 0) {
      await Merchant.updateOne({ _id: master._id }, { $inc: { walletBalance: split.master } })
    }
  } catch (err) {
    console.error(`Points split for bill ${transaction._id} (member ${member._id}) failed: ${err.message}`)
  }
}

async function findApprovedMerchantById(id) {
  const merchant = await Merchant.findById(id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  if (merchant.status !== 'approved') throw new ApiError(403, 'Your merchant account is not approved')
  return merchant
}

function normalizeCustomerEmail(value) {
  const email = String(value || '').trim().toLowerCase()
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ApiError(400, 'Please enter a valid email address')
  return email
}

// GET /merchants/me/customers?mobile= (or ?email=) — a member's name and points, so the merchant can redeem them.
// The answer carries the member's email, which the redeem call then uses.
export async function lookupCustomer(req, res) {
  await findApprovedMerchantById(req.user.id)
  const fields = 'name email mobile totalPoints'
  let member
  if (req.query.mobile !== undefined) {
    const mobile = String(req.query.mobile).trim()
    if (!/^\d{10}$/.test(mobile)) throw new ApiError(400, 'Please enter a valid 10-digit mobile number')
    member = await Member.findOne({ mobile }).select(fields)
    if (!member) throw new ApiError(404, 'No ALEOS member found with this mobile number')
  } else {
    member = await Member.findOne({ email: normalizeCustomerEmail(req.query.email) }).select(fields)
    if (!member) throw new ApiError(404, 'No ALEOS member found with this email')
  }
  // Points past their 60 days don't count
  if (await expirePoints(member._id)) member = await Member.findById(member._id).select(fields)
  res.json({
    success: true,
    customer: { name: member.name, email: member.email, mobile: member.mobile, totalPoints: member.totalPoints },
  })
}

// POST /merchants/me/redemptions  { email, points, otp? }
// First call (no otp) emails the member a code and answers 202 { otpRequired }; the merchant sends it again with
// the code. Then the points move from the member's balance into the merchant's wallet.
export async function redeemPoints(req, res) {
  const merchant = await findApprovedMerchantById(req.user.id)
  const email = normalizeCustomerEmail(req.body.email)
  const points = Number(req.body.points)
  if (!Number.isInteger(points) || points < 1) throw new ApiError(400, 'Enter a whole number of points to redeem')

  let member = await Member.findOne({ email })
  if (!member) throw new ApiError(404, 'No ALEOS member found with this email')
  // Points past their 60 days can't be used
  if (await expirePoints(member._id)) member = await Member.findById(member._id)
  if (member.totalPoints < points) {
    throw new ApiError(400, `This member has only ${member.totalPoints} points`)
  }

  if (!req.body.otp) {
    const sent = await issueOtp(email, 'redeem', {
      intro: `${merchant.businessName} wants to use ${points} of your ALEOS points. If you agree, give this code to the shop:`,
      // Same code on WhatsApp too (auth_otp template), when the member has a mobile number
      whatsappTo: member.mobile,
    })
    return res.status(202).json({ success: true, otpRequired: true, ...sent })
  }
  await consumeOtp(email, req.body.otp, 'redeem')
  // Anything that lapsed while the member was reading the code
  await expirePoints(member._id)

  // Take the points only if the member still has them, in one step
  const updatedMember = await Member.findOneAndUpdate(
    { _id: member._id, totalPoints: { $gte: points } },
    { $inc: { totalPoints: -points } },
    { returnDocument: 'after' },
  )
  if (!updatedMember) throw new ApiError(400, 'This member no longer has enough points')

  let updatedMerchant
  let redemption
  let placed = 0
  try {
    // Spend the soonest-expiring points first
    placed = await usePoints(member._id, points)
    updatedMerchant = await Merchant.findByIdAndUpdate(merchant._id, { $inc: { walletBalance: points } }, { returnDocument: 'after' })
    redemption = await Redemption.create({
      member: member._id,
      merchant: merchant._id,
      shopName: merchant.businessName,
      points,
      memberPointsAfter: updatedMember.totalPoints,
      merchantWalletAfter: updatedMerchant.walletBalance,
    })
  } catch (err) {
    // Undo both sides so no points are lost
    await Member.updateOne({ _id: member._id }, { $inc: { totalPoints: points } })
    if (placed) await unusePoints(member._id, placed)
    if (updatedMerchant) await Merchant.updateOne({ _id: merchant._id }, { $inc: { walletBalance: -points } })
    throw err
  }

  try {
    await sendMail({
      to: email,
      subject: `You used ${points} ALEOS points at ${merchant.businessName}`,
      text: `You used ${points} reward points at ${merchant.businessName}. Your ALEOS points balance is now ${updatedMember.totalPoints}.`,
      html: redeemEmailHtml({ merchant, points, totalPoints: updatedMember.totalPoints }),
    })
  } catch (err) {
    console.error(`Redemption email to ${email} failed: ${err.message}`)
  }

  await redemption.populate('member', 'name email')
  res.status(201).json({ success: true, redemption, walletBalance: updatedMerchant.walletBalance })
}

// GET /merchants/me/referrals — members who joined with this merchant's Merchant ID as their referral code
export async function getMyMerchantReferrals(req, res) {
  const merchant = await Merchant.findById(req.user.id).select('merchantId')
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  const referrals = merchant.merchantId
    ? await Member.find({ referredBy: merchant.merchantId }).select('name email createdAt').sort({ createdAt: -1 })
    : []
  res.json({ success: true, count: referrals.length, referrals })
}

// GET /merchants/me/passbook?limit=200 — every point in and out of the wallet, newest first, like a bank passbook.
// Built from the records that moved the points. The balance column is worked backwards from today's wallet
// balance, so it always ends on the real number.
export async function getMyPassbook(req, res) {
  const merchant = await Merchant.findById(req.user.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200))
  res.json({
    success: true,
    walletBalance: merchant.walletBalance ?? 0,
    walletOnHold: merchant.walletOnHold ?? 0, // held for pending payout requests
    entries: await buildPassbook(merchant, limit),
  })
}

// The newest `limit` wallet movements of a merchant, each with the balance right after it
async function buildPassbook(merchant, limit = 200) {
  const newest = { sort: { createdAt: -1 }, limit }
  const memberName = (m) => (m ? m.name || m.email : 'a removed member')

  const [payments, bills, withdrawals, redemptions, referralShares, masterShares, discountChanges] = await Promise.all([
    WalletPayment.find({ merchant: merchant._id }, null, newest),
    Transaction.find({ merchant: merchant._id, walletDebit: { $gt: 0 } }, null, { sort: { date: -1 }, limit }).populate(
      'member',
      'name email',
    ),
    // Only settled payouts moved points; pending ones are just held and rejected ones never left
    WalletWithdrawal.find({ merchant: merchant._id, status: 'paid' }, null, newest),
    Redemption.find({ merchant: merchant._id }, null, newest).populate('member', 'name email'),
    Transaction.find({ referrerMerchant: merchant._id, referrerPoints: { $gt: 0 } }, null, {
      sort: { date: -1 },
      limit,
    }).populate('member', 'name email'),
    merchant.isMaster
      ? Transaction.find({ masterPoints: { $gt: 0 } }, null, { sort: { date: -1 }, limit })
      : [],
    DiscountChange.find({ merchant: merchant._id, points: { $gt: 0 } }, null, newest),
  ])

  const entries = [
    ...payments.map((p) => ({
      id: `pay-${p._id}`,
      date: p.createdAt,
      type: p.kind === 'signup' ? 'Sign-up top-up' : 'Recharge',
      details:
        `Paid ₹${p.amount.toLocaleString('en-IN')} (incl. ` +
        (p.gst
          ? `₹${p.gst.toLocaleString('en-IN')} GST`
          : `₹${(p.convenienceFee || 0).toLocaleString('en-IN')} fee`) +
        (p.onboardingFee
          ? `, ₹${p.onboardingFee.toLocaleString('en-IN')} onboarding + ₹${(p.onboardingTax || 0).toLocaleString('en-IN')} GST)`
          : ')'),
      reference: p.reference,
      credit: p.points,
    })),
    ...bills.map((t) => ({
      id: `bill-${t._id}`,
      date: t.date,
      type: 'Points given',
      // How the bill's points were shared (member / referrer / ALEOS) isn't shown to the merchant
      details: `${memberName(t.member)} · ₹${t.purchaseAmount.toLocaleString('en-IN')} bill`,
      debit: t.walletDebit,
    })),
    ...withdrawals.map((w) => ({
      id: `out-${w._id}`,
      date: w.paidAt || w.createdAt, // when it was settled and the points left
      type: 'Withdrawal',
      details: `₹${w.amount.toLocaleString('en-IN')} to ${w.bankName || 'bank'} ··${w.accountLast4}${w.fee ? ` (fee ₹${w.fee}${w.gst ? ` + GST ₹${w.gst}` : ''})` : ''}`,
      reference: w.reference,
      debit: w.points,
    })),
    ...redemptions.map((r) => ({
      id: `used-${r._id}`,
      date: r.createdAt,
      type: 'Points used by member',
      details: memberName(r.member),
      credit: r.points,
    })),
    ...referralShares.map((t) => ({
      id: `ref-${t._id}`,
      date: t.date,
      type: 'Referral share',
      details: `${memberName(t.member)} (your referral) shopped at ${t.shopName}`,
      credit: t.referrerPoints,
    })),
    ...masterShares.map((t) => ({
      id: `aleos-${t._id}`,
      date: t.date,
      type: 'ALEOS share',
      details: `From a bill at ${t.shopName}`,
      credit: t.masterPoints,
    })),
    ...discountChanges.map((c) => ({
      id: `disc-${c._id}`,
      date: c.createdAt,
      type: 'Discount change',
      details: `Discount changed from ${c.fromPercent}% to ${c.toPercent}%`,
      debit: c.points,
    })),
  ]
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, limit)

  // Walk back from today's balance: before a credit there was less, before a debit there was more
  let balance = merchant.walletBalance ?? 0
  for (const entry of entries) {
    entry.balanceAfter = balance
    balance += (entry.debit || 0) - (entry.credit || 0)
  }
  return entries
}

// GET /merchants/me/redemptions — points members used at this shop, newest first
export async function getMyRedemptions(req, res) {
  const redemptions = await Redemption.find({ merchant: req.user.id }).populate('member', 'name email').sort({ createdAt: -1 })
  res.json({ success: true, redemptions })
}

function redeemEmailHtml({ merchant, points, totalPoints }) {
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#0f172a">
  <div style="font-size:20px;font-weight:800;color:#1d4ed8;margin-bottom:16px">ALEOS</div>
  <p style="margin:0 0 12px;font-size:15px">You used reward points at <strong>${escapeHtml(merchant.businessName)}</strong>.</p>
  <div style="font-size:28px;font-weight:800;background:#fef2f2;color:#b91c1c;border-radius:12px;padding:16px;text-align:center">−${points} points</div>
  <p style="margin:16px 0 0;font-size:15px">Your points balance is now <strong>${totalPoints}</strong>.</p>
  <p style="margin:12px 0 0;font-size:13px;color:#64748b">If you didn't approve this, contact ALEOS support right away.</p>
</div>`
}

// Where customers log in
const loginLink = memberLoginLink

// validUntil: when these points expire (only while points expiry is on)
function pointsEmailText({ merchant, points, amount, totalPoints, isNewMember, validUntil }) {
  const link = loginLink()
  return [
    `You earned ${points} reward points at ${merchant.businessName} on your ₹${amount.toLocaleString('en-IN')} purchase.`,
    ...(validUntil ? [`These points are valid until ${formatDMY(validUntil)} — use them before then.`] : []),
    `Your ALEOS points balance is now ${totalPoints}.`,
    isNewMember
      ? `An ALEOS account has been created for you with this email. Log in${link ? ` at ${link}` : ''} with this email to add your name and see your points.`
      : `Log in${link ? ` at ${link}` : ''} to see your points.`,
  ].join('\n\n')
}

function pointsEmailHtml({ merchant, points, amount, totalPoints, isNewMember, validUntil }) {
  const link = loginLink()
  const loginText = link ? `<a href="${escapeHtml(link)}" style="color:#1d4ed8;font-weight:700">Log in</a>` : 'Log in'
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#0f172a">
  <div style="font-size:20px;font-weight:800;color:#1d4ed8;margin-bottom:16px">ALEOS</div>
  <p style="margin:0 0 12px;font-size:15px">You earned reward points at <strong>${escapeHtml(merchant.businessName)}</strong> on your ₹${amount.toLocaleString('en-IN')} purchase.</p>
  <div style="font-size:28px;font-weight:800;background:#ecfdf5;color:#047857;border-radius:12px;padding:16px;text-align:center">+${points} points</div>${
    validUntil
      ? `
  <p style="margin:12px 0 0;font-size:14px;text-align:center;color:#334155">Promotional Credit Valid Until <strong>${formatDMY(validUntil)}</strong></p>`
      : ''
  }
  <p style="margin:16px 0 0;font-size:15px">Your points balance is now <strong>${totalPoints}</strong>.</p>
  <p style="margin:12px 0 0;font-size:13px;color:#64748b">${
    isNewMember
      ? `An ALEOS account has been created for you with this email. ${loginText} with this email to add your name and see your points.`
      : `${loginText} to see all your points.`
  }</p>
</div>`
}

// GET /admin/merchants?status=pending&search=&page=1&limit=20
// search matches part of the business name, owner, city, email or Merchant ID, or part of the mobile number
export async function listMerchants(req, res) {
  const filter = req.query.status ? { status: req.query.status } : {}
  const search = String(req.query.search || '').trim().slice(0, 100)
  if (search) {
    const contains = { $regex: escapeRegex(search), $options: 'i' }
    filter.$or = [
      { businessName: contains },
      { ownerName: contains },
      { city: contains },
      { state: contains },
      { pincode: contains },
      { email: contains },
      { merchantId: contains },
      ...(/^\d+$/.test(search) ? [{ mobile: { $regex: escapeRegex(search) } }] : []),
    ]
  }
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1)
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20))
  const [merchants, total] = await Promise.all([
    Merchant.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    Merchant.countDocuments(filter),
  ])
  res.json({
    success: true,
    count: merchants.length,
    merchants,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  })
}

// GET /admin/master-merchant — the company's ALEOS merchant account (created the first time), with a few totals
export async function getMasterMerchantForAdmin(req, res) {
  const merchant = await getMasterMerchant()
  const [txTotals, referrals] = await Promise.all([
    Transaction.aggregate([
      { $match: { merchant: merchant._id } },
      // totalPoints = everything the shop gave on the bill; older bills only have pointsEarned
      { $group: { _id: null, count: { $sum: 1 }, points: { $sum: { $ifNull: ['$totalPoints', '$pointsEarned'] } } } },
    ]),
    Member.countDocuments({ referredBy: merchant.merchantId }),
  ])
  res.json({
    success: true,
    merchant,
    summary: { pointsGiven: txTotals[0]?.points ?? 0, billsCount: txTotals[0]?.count ?? 0, referrals },
  })
}

// POST /admin/master-merchant/session — a merchant login for the master account, so the admin can use the
// normal merchant dashboard for it (no email OTP: the admin login already proves who this is)
export async function openMasterMerchantSession(req, res) {
  const merchant = await getMasterMerchant()
  res.json({ success: true, token: signToken(merchant._id, 'merchant'), merchant })
}

// GET /admin/merchants/:id — everything about one merchant for the admin profile page
export async function getMerchantProfile(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, 'Merchant not found')
  const merchant = await Merchant.findById(req.params.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')

  const byMerchant = { merchant: merchant._id }
  const [transactions, txTotals, redemptions, redeemTotals, withdrawals, withdrawTotals, payments, referrals, discountChanges] =
    await Promise.all([
      Transaction.find(byMerchant).populate('member', 'name email').sort({ date: -1 }).limit(20),
      Transaction.aggregate([
        { $match: byMerchant },
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            points: { $sum: { $ifNull: ['$totalPoints', '$pointsEarned'] } },
            sales: { $sum: '$purchaseAmount' },
          },
        },
      ]),
      Redemption.find(byMerchant).populate('member', 'name email').sort({ createdAt: -1 }).limit(200),
      Redemption.aggregate([{ $match: byMerchant }, { $group: { _id: null, count: { $sum: 1 }, points: { $sum: '$points' } } }]),
      WalletWithdrawal.find(byMerchant).sort({ createdAt: -1 }).limit(200),
      WalletWithdrawal.aggregate([
        { $match: { ...byMerchant, status: 'paid' } }, // settled payouts only
        { $group: { _id: null, count: { $sum: 1 }, points: { $sum: '$points' }, amount: { $sum: '$amount' }, fees: { $sum: '$fee' }, gst: { $sum: '$gst' } } },
      ]),
      WalletPayment.find(byMerchant).sort({ createdAt: -1 }),
      merchant.merchantId ? Member.countDocuments({ referredBy: merchant.merchantId }) : 0,
      // Every change of the discount %, newest first, with when it happened and the fee taken
      DiscountChange.find(byMerchant).sort({ createdAt: -1 }).limit(500),
    ])

  res.json({
    success: true,
    merchant,
    summary: {
      pointsGiven: txTotals[0]?.points ?? 0,
      salesRecorded: txTotals[0]?.sales ?? 0,
      billsCount: txTotals[0]?.count ?? 0,
      pointsRedeemed: redeemTotals[0]?.points ?? 0,
      redemptionsCount: redeemTotals[0]?.count ?? 0,
      pointsWithdrawn: withdrawTotals[0]?.points ?? 0,
      amountWithdrawn: withdrawTotals[0]?.amount ?? 0,
      withdrawalFees: withdrawTotals[0]?.fees ?? 0,
      withdrawalGst: withdrawTotals[0]?.gst ?? 0,
      amountRecharged: payments.reduce((sum, p) => sum + p.rechargeAmount, 0),
      rechargeFees: payments.reduce((sum, p) => sum + (p.convenienceFee || 0), 0),
      rechargeGst: payments.reduce((sum, p) => sum + (p.gst || 0), 0),
      referrals,
    },
    transactions,
    redemptions,
    withdrawals,
    payments,
    discountChanges,
    // Same passbook the merchant sees on their own dashboard
    passbook: await buildPassbook(merchant),
  })
}

// PATCH /admin/merchants/:id/status  { status: 'approved' | 'rejected' | 'pending' }
export async function updateMerchantStatus(req, res) {
  const merchant = await Merchant.findById(req.params.id)
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  if (merchant.isMaster) throw new ApiError(400, 'The ALEOS master merchant is always approved')
  const wasApproved = merchant.status === 'approved'
  merchant.status = req.body.status
  // Only validate the status — older merchants were saved before trade license / bank details were required
  await merchant.save({ validateModifiedOnly: true })

  // Email the merchant only when they newly become approved. A failed email is logged
  // but doesn't undo the approval.
  if (merchant.status === 'approved' && !wasApproved) {
    try {
      await sendMail({
        to: merchant.email,
        subject: `${merchant.businessName} is approved on ALEOS`,
        text: `Hi ${merchant.ownerName}, good news! ${merchant.businessName} has been approved as an ALEOS merchant${merchant.merchantId ? ` (Merchant ID: ${merchant.merchantId})` : ''}. You can now start issuing reward points to members.`,
        html: approvalEmailHtml(merchant),
      })
    } catch (err) {
      console.error(`Approval email to ${merchant.email} failed: ${err.message}`)
    }
  }

  res.json({ success: true, merchant })
}

function approvalEmailHtml(merchant) {
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#0f172a">
  <div style="font-size:20px;font-weight:800;color:#1d4ed8;margin-bottom:16px">ALEOS</div>
  <p style="margin:0 0 12px;font-size:15px">Hi ${escapeHtml(merchant.ownerName)},</p>
  <p style="margin:0 0 12px;font-size:15px">Good news! <strong>${escapeHtml(merchant.businessName)}</strong> has been approved as an ALEOS merchant.</p>
  <div style="font-size:15px;font-weight:700;background:#ecfdf5;color:#047857;border-radius:12px;padding:16px;text-align:center">✅ Application approved</div>
  ${merchant.merchantId ? `<p style="margin:16px 0 0;font-size:15px">Your Merchant ID: <strong style="font-family:monospace;letter-spacing:1px">${escapeHtml(merchant.merchantId)}</strong></p>` : ''}
  <p style="margin:16px 0 0;font-size:13px;color:#64748b">You can now start issuing reward points to members. Reply to this email if you have any questions.</p>
</div>`
}
