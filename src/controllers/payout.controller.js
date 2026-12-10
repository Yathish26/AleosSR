import mongoose from 'mongoose'
import Merchant from '../models/Merchant.js'
import WalletWithdrawal from '../models/WalletWithdrawal.js'
import ApiError from '../utils/ApiError.js'
import { escapeHtml } from '../utils/html.js'
import { sendMail } from '../utils/mailer.js'

// Payouts: merchants' marketing reimbursement claims (WalletWithdrawal). A claim starts 'pending' with its points
// held on the merchant's wallet; the admin settles it ('paid' — the points leave the wallet) or rejects it
// ('rejected' — the hold is released). The merchant is emailed at each step.

const STATUSES = ['pending', 'paid', 'rejected']
const MERCHANT_FIELDS = 'businessName merchantId ownerName email mobile walletBalance walletOnHold'

const rupees = (n) => `₹${(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const pts = (n) => `${(n ?? 0).toLocaleString('en-IN')} pts`

// GET /admin/payouts?status=pending&page=1&limit=20 — newest first (pending: oldest first, so they're handled in
// order), with how many there are of each status for the tabs
export async function listPayouts(req, res) {
  const status = STATUSES.includes(req.query.status) ? req.query.status : 'pending'
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20))
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1)

  const [payouts, total, counts, pendingTotals] = await Promise.all([
    WalletWithdrawal.find({ status })
      .populate('merchant', MERCHANT_FIELDS)
      .sort({ createdAt: status === 'pending' ? 1 : -1 })
      .skip((page - 1) * limit)
      .limit(limit),
    WalletWithdrawal.countDocuments({ status }),
    WalletWithdrawal.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    WalletWithdrawal.aggregate([
      { $match: { status: 'pending' } },
      { $group: { _id: null, points: { $sum: '$points' }, amount: { $sum: '$amount' } } },
    ]),
  ])
  res.json({
    success: true,
    status,
    payouts,
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
    counts: Object.fromEntries(STATUSES.map((s) => [s, counts.find((c) => c._id === s)?.count ?? 0])),
    // What all pending requests add up to: points held and ₹ to transfer
    pending: { points: pendingTotals[0]?.points ?? 0, amount: pendingTotals[0]?.amount ?? 0 },
  })
}

async function findPayout(id) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Payout request not found')
  const payout = await WalletWithdrawal.findById(id)
  if (!payout) throw new ApiError(404, 'Payout request not found')
  return payout
}

const alreadyHandled = (payout) =>
  new ApiError(409, `This request was already ${payout.status === 'paid' ? 'settled' : 'rejected'}. Refresh to see it.`)

// POST /admin/payouts/:id/approve  { reference? } — settle: the admin has sent (or is sending) the money. The held
// points leave the merchant's wallet now. reference = the bank transfer's UTR, if the admin has it.
export async function approvePayout(req, res) {
  const found = await findPayout(req.params.id)
  if (found.status !== 'pending') throw alreadyHandled(found)
  const reference = String(req.body.reference || '').trim().slice(0, 100) || undefined

  // Claim it first so two admins (or a double click) can't settle it twice
  const payout = await WalletWithdrawal.findOneAndUpdate(
    { _id: found._id, status: 'pending' },
    { $set: { status: 'paid', paidAt: new Date(), reviewedBy: req.user.id, ...(reference && { reference }) } },
    { returnDocument: 'after' },
  )
  if (!payout) throw alreadyHandled(await findPayout(found._id))

  // The points were held for this request, so they're in the wallet: take them and release the hold together
  const merchant = await Merchant.findOneAndUpdate(
    { _id: payout.merchant, walletBalance: { $gte: payout.points }, walletOnHold: { $gte: payout.points } },
    { $inc: { walletBalance: -payout.points, walletOnHold: -payout.points } },
    { returnDocument: 'after' },
  )
  if (!merchant) {
    // Shouldn't happen (the points were held) — put the request back so nothing is half-done
    await WalletWithdrawal.updateOne(
      { _id: payout._id },
      { $set: { status: 'pending' }, $unset: { paidAt: 1, reviewedBy: 1, reference: 1 } },
    )
    throw new ApiError(409, "The merchant's wallet doesn't have these points held any more. Please reject this request.")
  }
  payout.walletBalanceAfter = merchant.walletBalance
  await WalletWithdrawal.updateOne({ _id: payout._id }, { $set: { walletBalanceAfter: merchant.walletBalance } })

  await notify(merchant, payout, 'paid')
  await payout.populate('merchant', MERCHANT_FIELDS)
  res.json({ success: true, payout })
}

// POST /admin/payouts/:id/reject  { reason } — the points are released back to the merchant
export async function rejectPayout(req, res) {
  const reason = String(req.body.reason || '').trim().slice(0, 500)
  if (!reason) throw new ApiError(400, 'Please give a reason — the merchant sees it in their email')
  const found = await findPayout(req.params.id)
  if (found.status !== 'pending') throw alreadyHandled(found)

  const payout = await WalletWithdrawal.findOneAndUpdate(
    { _id: found._id, status: 'pending' },
    { $set: { status: 'rejected', rejectedAt: new Date(), rejectionReason: reason, reviewedBy: req.user.id } },
    { returnDocument: 'after' },
  )
  if (!payout) throw alreadyHandled(await findPayout(found._id))

  // Release the hold (never below 0)
  let merchant = await Merchant.findOneAndUpdate(
    { _id: payout.merchant, walletOnHold: { $gte: payout.points } },
    { $inc: { walletOnHold: -payout.points } },
    { returnDocument: 'after' },
  )
  if (!merchant) {
    console.error(`Payout ${payout._id}: merchant ${payout.merchant} had less than ${payout.points} pts on hold — set to 0`)
    merchant = await Merchant.findByIdAndUpdate(payout.merchant, { $set: { walletOnHold: 0 } }, { returnDocument: 'after' })
  }

  if (merchant) await notify(merchant, payout, 'rejected')
  await payout.populate('merchant', MERCHANT_FIELDS)
  res.json({ success: true, payout })
}

// ---------- Emails ----------

// Where ALEOS hears about new payout requests: PAYOUT_NOTIFY_TO, else INVOICE_COPY_TO, else the Gmail account
// that sends emails
const aleosInbox = () => process.env.PAYOUT_NOTIFY_TO?.trim() || process.env.INVOICE_COPY_TO?.trim() || process.env.GMAIL_USER?.trim()

function emailShell(title, bodyHtml) {
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:440px;margin:0 auto;padding:24px;color:#0f172a">
  <div style="font-size:20px;font-weight:800;color:#1d4ed8;margin-bottom:16px">ALEOS</div>
  <p style="margin:0 0 12px;font-size:16px;font-weight:700">${title}</p>
  ${bodyHtml}
</div>`
}

// The claim's figures as a small table
function payoutTable(payout) {
  const rows = [
    ['Points claimed', pts(payout.points)],
    [`Deduction (${payout.feePercent ?? 0}%)`, `− ${rupees(payout.fee)}`],
    ...(payout.gst ? [[`GST (${payout.gstPercent}% on deduction)`, `− ${rupees(payout.gst)}`]] : []),
    ['Amount to bank', `<strong>${rupees(payout.amount)}</strong>`],
    ['Bank account', `${escapeHtml(payout.bankName || 'Bank')} ··${escapeHtml(payout.accountLast4 || '')}`],
    ...(payout.reference ? [['Transfer reference', escapeHtml(payout.reference)]] : []),
  ]
  return `
  <table style="width:100%;border-collapse:collapse;font-size:14px;margin:8px 0 12px">
    ${rows
      .map(
        ([k, v]) =>
          `<tr><td style="padding:6px 0;color:#64748b;border-bottom:1px solid #f1f5f9">${k}</td><td style="padding:6px 0;text-align:right;border-bottom:1px solid #f1f5f9">${v}</td></tr>`,
      )
      .join('')}
  </table>`
}

function payoutText(payout) {
  return [
    `Points claimed: ${pts(payout.points)}`,
    `Deduction (${payout.feePercent ?? 0}%): ${rupees(payout.fee)}`,
    ...(payout.gst ? [`GST (${payout.gstPercent}% on deduction): ${rupees(payout.gst)}`] : []),
    `Amount to bank: ${rupees(payout.amount)}`,
    `Bank account: ${payout.bankName || 'Bank'} ··${payout.accountLast4 || ''}`,
    ...(payout.reference ? [`Transfer reference: ${payout.reference}`] : []),
  ].join('\n')
}

async function send(mail, what) {
  try {
    await sendMail(mail)
  } catch (err) {
    console.error(`Payout email (${what}) to ${mail.to} failed: ${err.message}`)
  }
}

// To the merchant when a claim is settled or rejected
async function notify(merchant, payout, outcome) {
  const name = merchant.ownerName || merchant.businessName
  if (outcome === 'paid') {
    await send(
      {
        to: merchant.email,
        subject: `Your ALEOS payout of ${rupees(payout.amount)} is settled`,
        text: `Hi ${name},\n\nYour marketing reimbursement claim has been approved and settled.\n\n${payoutText(payout)}\n\n${pts(payout.points)} have been deducted from your wallet. Your wallet balance is now ${pts(merchant.walletBalance)}.`,
        html: emailShell(
          'Your payout is settled ✅',
          `<p style="margin:0 0 8px;font-size:15px">Hi ${escapeHtml(name)}, your marketing reimbursement claim has been approved and settled.</p>
  ${payoutTable(payout)}
  <p style="margin:0;font-size:14px">${pts(payout.points)} have been deducted from your wallet. Your wallet balance is now <strong>${pts(merchant.walletBalance)}</strong>.</p>`,
        ),
      },
      'settled',
    )
  } else {
    await send(
      {
        to: merchant.email,
        subject: `Your ALEOS payout request of ${pts(payout.points)} was not approved`,
        text: `Hi ${name},\n\nYour marketing reimbursement claim of ${pts(payout.points)} was not approved.\n\nReason: ${payout.rejectionReason}\n\nThe ${pts(payout.points)} held for it are available in your wallet again. Reply to this email if you have any questions.`,
        html: emailShell(
          'Your payout request was not approved',
          `<p style="margin:0 0 8px;font-size:15px">Hi ${escapeHtml(name)}, your marketing reimbursement claim of <strong>${pts(payout.points)}</strong> was not approved.</p>
  <div style="background:#fef2f2;border-left:4px solid #ef4444;padding:10px 12px;font-size:14px;margin:8px 0 12px"><strong>Reason:</strong> ${escapeHtml(payout.rejectionReason)}</div>
  <p style="margin:0;font-size:14px">The ${pts(payout.points)} held for it are available in your wallet again. Reply to this email if you have any questions.</p>`,
        ),
      },
      'rejected',
    )
  }
}

// When a merchant submits a claim: a confirmation to them, and a heads-up to ALEOS to review it
export async function emailPayoutRequested(merchant, payout) {
  const name = merchant.ownerName || merchant.businessName
  await send(
    {
      to: merchant.email,
      subject: `We received your ALEOS payout request of ${pts(payout.points)}`,
      text: `Hi ${name},\n\nWe've received your marketing reimbursement claim. It's waiting for approval — we'll email you once it's settled.\n\n${payoutText(payout)}\n\nThe ${pts(payout.points)} are on hold in your wallet until then.`,
      html: emailShell(
        'Payout request received',
        `<p style="margin:0 0 8px;font-size:15px">Hi ${escapeHtml(name)}, we've received your marketing reimbursement claim. It's waiting for approval — we'll email you once it's settled.</p>
  ${payoutTable(payout)}
  <p style="margin:0;font-size:14px">The ${pts(payout.points)} are on hold in your wallet until then.</p>`,
      ),
    },
    'requested',
  )
  const inbox = aleosInbox()
  if (inbox && inbox.toLowerCase() !== String(merchant.email).toLowerCase()) {
    await send(
      {
        to: inbox,
        subject: `New payout request: ${merchant.businessName} — ${rupees(payout.amount)}`,
        text: `${merchant.businessName}${merchant.merchantId ? ` (${merchant.merchantId})` : ''} asked for a payout.\n\n${payoutText(payout)}\n\nReview it in the admin panel under Payouts.`,
        html: emailShell(
          'New payout request',
          `<p style="margin:0 0 8px;font-size:15px"><strong>${escapeHtml(merchant.businessName)}</strong>${merchant.merchantId ? ` (${escapeHtml(merchant.merchantId)})` : ''} asked for a payout.</p>
  ${payoutTable(payout)}
  <p style="margin:0;font-size:14px">Review it in the admin panel under <strong>Payouts</strong>.</p>`,
        ),
      },
      'admin notice',
    )
  }
}
