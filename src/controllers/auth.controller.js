import crypto from 'node:crypto'
import Member from '../models/Member.js'
import Merchant, { MASTER_MERCHANT_ID } from '../models/Merchant.js'
import Otp from '../models/Otp.js'
import ApiError from '../utils/ApiError.js'
import { escapeHtml } from '../utils/html.js'
import { isEmailConfigured, sendMail } from '../utils/mailer.js'
import { signToken } from '../utils/token.js'

const EMAIL_RE = /^\S+@\S+\.\S+$/
const MOBILE_RE = /^\d{10}$/
const MAX_OTP_ATTEMPTS = 5

// Code that lets the very first members join before anyone has a referral code to share
const rootReferralCode = () => (process.env.ROOT_REFERRAL_CODE || 'ALEOS').toUpperCase()

function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase()
  if (!EMAIL_RE.test(value)) throw new ApiError(400, 'Please enter a valid email')
  return value
}

// Checks the OTP for this email and deletes it once used. Throws if wrong or expired.
// Pass { keep: true } to check it without using it up (e.g. before a paid bank check, ahead of the real submit).
// keep: check the code but leave it usable. extendMinutes (with keep): also keep it valid that much longer from now.
export async function consumeOtp(email, otp, account = 'member', { keep = false, extendMinutes = 0 } = {}) {
  if (!otp) throw new ApiError(400, 'OTP is required')

  const record = await Otp.findOne({ email, account })
  if (!record || record.expiresAt < new Date()) throw new ApiError(400, 'OTP expired or not requested')
  if (record.attempts >= MAX_OTP_ATTEMPTS) throw new ApiError(429, 'Too many attempts, request a new OTP')

  if (record.code !== String(otp).trim()) {
    record.attempts += 1
    await record.save()
    throw new ApiError(400, 'Invalid OTP')
  }
  if (!keep) await record.deleteOne()
  else if (extendMinutes > 0) {
    record.expiresAt = new Date(Date.now() + extendMinutes * 60 * 1000)
    await record.save()
  }
}

// How long a merchant-join code stays usable once checked: the rest of the sign-up form (bank check, payment,
// submit) still sends it, and filling everything in can take longer than the normal expiry
const MERCHANT_JOIN_SESSION_MINUTES = 60

function otpEmailHtml(code, expiryMinutes, intro) {
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#0f172a">
  <div style="font-size:20px;font-weight:800;color:#1d4ed8;margin-bottom:16px">ALEOS</div>
  <p style="margin:0 0 12px;font-size:15px">${escapeHtml(intro)}</p>
  <div style="font-size:32px;font-weight:800;letter-spacing:8px;background:#eff6ff;border-radius:12px;padding:16px;text-align:center">${code}</div>
  <p style="margin:16px 0 0;font-size:13px;color:#64748b">This code expires in ${expiryMinutes} minutes. If you didn't request it, you can ignore this email.</p>
</div>`
}

// Merchants can only log in once an admin has approved them
async function findApprovedMerchant(email) {
  const merchant = await Merchant.findOne({ email })
  if (!merchant) throw new ApiError(404, 'No merchant found with this email. Please apply first.')
  if (merchant.status === 'pending') throw new ApiError(403, 'Your application is still waiting for approval.')
  if (merchant.status === 'rejected') throw new ApiError(403, 'Your merchant application was not approved.')
  return merchant
}

// POST /auth/otp/send  { email, purpose: 'join' | 'login' | 'merchant-join' | 'merchant-login' }
export async function sendOtp(req, res) {
  const email = normalizeEmail(req.body.email)
  const purpose = ['login', 'merchant-join', 'merchant-login'].includes(req.body.purpose) ? req.body.purpose : 'join'
  const account = purpose.startsWith('merchant-') ? 'merchant' : 'member'

  if (purpose === 'merchant-login') {
    await findApprovedMerchant(email)
  } else if (purpose === 'merchant-join') {
    if (await Merchant.exists({ email })) throw new ApiError(409, 'A business is already registered with this email')
  } else {
    const exists = await Member.exists({ email })
    if (purpose === 'join' && exists) throw new ApiError(409, 'This email is already registered. Please log in.')
    if (purpose === 'login' && !exists) throw new ApiError(404, 'No member found with this email. Please join first.')
  }

  res.json({ success: true, ...(await issueOtp(email, account)) })
}

// POST /auth/otp/verify  { email, otp, purpose: 'merchant-join' }
// The merchant sign-up checks the email first, before the rest of the form. The code is not used up (the later
// steps send it again) and stays valid for MERCHANT_JOIN_SESSION_MINUTES.
export async function verifyOtp(req, res) {
  const email = normalizeEmail(req.body.email)
  if (req.body.purpose !== 'merchant-join') throw new ApiError(400, 'Unsupported OTP purpose')
  if (await Merchant.exists({ email })) throw new ApiError(409, 'A business is already registered with this email')

  await consumeOtp(email, req.body.otp, 'merchant', { keep: true, extendMinutes: MERCHANT_JOIN_SESSION_MINUTES })
  res.json({ success: true, message: 'Email verified' })
}

// Creates a fresh 6-digit code for this email + account and emails it. Returns { message, otp? } —
// without an email provider, development gets the code back so the flow can be tested.
export async function issueOtp(email, account, { intro = 'Your verification code is:' } = {}) {
  const code = crypto.randomInt(100000, 1000000).toString()
  // 15 by default: the merchant form needs the code for its bank check and payment before the final submit
  const expiryMinutes = Number(process.env.OTP_EXPIRY_MINUTES) || 15

  await Otp.deleteMany({ email, account })
  await Otp.create({ email, account, code, expiresAt: new Date(Date.now() + expiryMinutes * 60 * 1000) })

  try {
    await sendMail({
      to: email,
      subject: `${code} is your ALEOS verification code`,
      text: `${intro} ${code}. It expires in ${expiryMinutes} minutes. If you didn't request this, you can ignore this email.`,
      html: otpEmailHtml(code, expiryMinutes, intro),
    })
  } catch (err) {
    console.error(`OTP email to ${email} failed: ${err.message}`)
    await Otp.deleteMany({ email, account })
    throw new ApiError(502, 'Could not send the OTP email right now. Please try again in a minute.')
  }

  return {
    message: `OTP sent to ${email}`,
    ...(!isEmailConfigured && process.env.NODE_ENV === 'development' && { otp: code }),
  }
}

// POST /auth/member/join  { name, email, mobile, address, pincode, referralCode, otp }
export async function joinMember(req, res) {
  const email = normalizeEmail(req.body.email)
  const name = String(req.body.name || '').trim()
  const mobile = String(req.body.mobile || '').trim()
  const address = String(req.body.address || '').trim()
  const pincode = String(req.body.pincode || '').trim()
  // No referral code → the member joins under the ALEOS master merchant
  const referralCode = String(req.body.referralCode || '').trim().toUpperCase() || MASTER_MERCHANT_ID

  if (!name) throw new ApiError(400, 'Name is required')
  if (!MOBILE_RE.test(mobile)) throw new ApiError(400, 'Please enter a valid 10-digit mobile number')
  if (!address) throw new ApiError(400, 'Address is required')
  if (!/^\d{6}$/.test(pincode)) throw new ApiError(400, 'Please enter a valid 6-digit pincode')

  // A valid code is the root code, a member's own code, or an approved merchant's Merchant ID
  const validCode =
    referralCode === rootReferralCode() ||
    (await Member.exists({ referralCode })) ||
    (await Merchant.exists({ merchantId: referralCode, status: 'approved' }))
  if (!validCode) throw new ApiError(400, 'Invalid referral code')
  if (await Member.exists({ email })) throw new ApiError(409, 'This email is already registered. Please log in.')
  if (await Member.exists({ mobile })) throw new ApiError(409, 'This mobile number is already registered')

  await consumeOtp(email, req.body.otp)

  const member = await Member.create({ name, email, mobile, address, pincode, referredBy: referralCode })
  res.status(201).json({ success: true, token: signToken(member._id, 'member'), member })
}

// POST /auth/member/login  { email, otp }
export async function loginMember(req, res) {
  const email = normalizeEmail(req.body.email)
  const member = await Member.findOne({ email })
  if (!member) throw new ApiError(404, 'No member found with this email. Please join first.')

  await consumeOtp(email, req.body.otp)
  res.json({ success: true, token: signToken(member._id, 'member'), member })
}

// POST /auth/merchant/login  { email, otp }
export async function loginMerchant(req, res) {
  const email = normalizeEmail(req.body.email)
  const merchant = await findApprovedMerchant(email)

  await consumeOtp(email, req.body.otp, 'merchant')
  res.json({ success: true, token: signToken(merchant._id, 'merchant'), merchant })
}

// POST /auth/admin/login  { username, password }
// For now the admin login is fixed: ADMIN_USERNAME / ADMIN_PASSWORD from .env (no database lookup).
export async function adminLogin(req, res) {
  const { username, password } = req.body
  if (!username || !password) throw new ApiError(400, 'Username and password are required')

  const adminUsername = process.env.ADMIN_USERNAME || 'admin'
  const adminPassword = process.env.ADMIN_PASSWORD || 'admin123'

  if (username.trim().toLowerCase() !== adminUsername.toLowerCase() || password !== adminPassword) {
    throw new ApiError(401, 'Invalid Admin ID or Password')
  }

  res.json({
    success: true,
    token: signToken(adminUsername, 'admin'),
    admin: { username: adminUsername },
  })
}
