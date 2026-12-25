import crypto from 'node:crypto'
import Member, { memberOtpKey } from '../models/Member.js'
import Merchant, { MASTER_MERCHANT_ID } from '../models/Merchant.js'
import MerchantSignupDraft, { DRAFT_FIELDS } from '../models/MerchantSignupDraft.js'
import Otp from '../models/Otp.js'
import WalletPayment from '../models/WalletPayment.js'
import { checkPasswordRules } from '../utils/password.js'
import ApiError from '../utils/ApiError.js'
import { escapeHtml } from '../utils/html.js'
import { isEmailConfigured, sendMail } from '../utils/mailer.js'
import { signToken } from '../utils/token.js'
import { isWhatsappConfigured, sendWhatsappOtp } from '../utils/whatsapp.js'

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

// How far a sign-up got, as the sign-up page shows it: each of the 5 steps reached counts; paid = 90% (only
// Submit left). Keep in step with progressPercent in the website's JoinMerchant page.
const SIGNUP_STEPS = 5
function signupProgressPercent(step = 0, paid = false) {
  return paid ? 90 : Math.round((Math.min(Math.max(step || 0, 0), SIGNUP_STEPS - 1) / SIGNUP_STEPS) * 100)
}

// No merchant account for this email: if they started signing up (verified the email, or even paid) but never
// pressed Submit, say so and point them back to the sign-up instead of "no account found"
async function throwNoMerchant(email) {
  const [draft, paid] = await Promise.all([
    MerchantSignupDraft.findOne({ email }).select('step'),
    WalletPayment.exists({ kind: 'signup', email, merchant: { $exists: false } }),
  ])
  if (draft || paid) {
    const percent = signupProgressPercent(draft?.step, Boolean(paid))
    throw new ApiError(
      409,
      `Your merchant sign-up is ${percent}% done but not submitted yet. Continue it with this email and press Submit to send your application.`,
      'SIGNUP_INCOMPLETE',
    )
  }
  throw new ApiError(404, 'No merchant found with this email. Please apply first.')
}

// Merchants can only log in once an admin has approved them
async function findApprovedMerchant(email) {
  const merchant = await Merchant.findOne({ email })
  if (!merchant) await throwNoMerchant(email)
  if (merchant.status === 'pending') throw new ApiError(403, 'Your application is still waiting for approval.')
  if (merchant.status === 'rejected') throw new ApiError(403, 'Your merchant application was not approved.')
  return merchant
}

// The member registered with this 10-digit mobile number (for "log in with mobile")
async function findMemberByMobile(rawMobile) {
  const mobile = String(rawMobile || '').trim()
  if (!MOBILE_RE.test(mobile)) throw new ApiError(400, 'Please enter a valid 10-digit mobile number')
  const member = await Member.findOne({ mobile })
  if (!member) throw new ApiError(404, 'No member found with this mobile number. Please join first.')
  return member
}

// Joining as a member: the mobile number is proved with a WhatsApp code, kept under its own key and account so
// it can't be mixed up with a login code
const joinMobileOtpKey = (mobile) => `mobile:${mobile}`

// POST /auth/otp/send  { email, purpose: 'join' | 'login' | 'merchant-join' | 'merchant-login' }
//                  or  { mobile, purpose: 'login' } — member login code sent on WhatsApp instead of email
//                  or  { mobile, purpose: 'join' } — WhatsApp code proving the mobile number when joining
export async function sendOtp(req, res) {
  if (req.body.mobile !== undefined && !req.body.email) {
    if (req.body.purpose === 'join') {
      const mobile = String(req.body.mobile || '').trim()
      if (!MOBILE_RE.test(mobile)) throw new ApiError(400, 'Please enter a valid 10-digit mobile number')
      if (await Member.exists({ mobile })) {
        throw new ApiError(409, 'This mobile number already has an ALEOS account. Please log in with your mobile number.')
      }
      const sent = await issueWhatsappCode(joinMobileOtpKey(mobile), 'member-mobile', mobile)
      return res.json({ success: true, ...sent })
    }
    if (req.body.purpose !== 'login') throw new ApiError(400, 'Mobile OTP is only for member login')
    const member = await findMemberByMobile(req.body.mobile)
    return res.json({ success: true, ...(await issueWhatsappOtp(member)) })
  }

  const email = normalizeEmail(req.body.email)
  const purpose = ['login', 'merchant-join', 'merchant-login', 'merchant-reset'].includes(req.body.purpose)
    ? req.body.purpose
    : 'join'
  const account = purpose.startsWith('merchant-') ? 'merchant' : 'member'

  if (purpose === 'merchant-login') {
    await findApprovedMerchant(email)
  } else if (purpose === 'merchant-reset') {
    await findMerchantForReset(email)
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
// -> { draft, payment } when this email started signing up before: the saved form and step, and a sign-up
// payment that was made but not used yet, so the page can carry on where they left off (both null otherwise).
export async function verifyOtp(req, res) {
  const email = normalizeEmail(req.body.email)
  if (req.body.purpose !== 'merchant-join') throw new ApiError(400, 'Unsupported OTP purpose')
  if (await Merchant.exists({ email })) throw new ApiError(409, 'A business is already registered with this email')

  await consumeOtp(email, req.body.otp, 'merchant', { keep: true, extendMinutes: MERCHANT_JOIN_SESSION_MINUTES })
  const [draft, payment] = await Promise.all([
    MerchantSignupDraft.findOne({ email }),
    WalletPayment.findOne({ kind: 'signup', email, merchant: { $exists: false } }),
  ])
  res.json({
    success: true,
    message: draft || payment ? 'Email verified — welcome back, your sign-up is where you left it' : 'Email verified',
    draft: draft && { category: draft.category, step: draft.step, rechargeAmount: draft.rechargeAmount, form: draft.form },
    payment: payment && {
      ...payment.toJSON(),
      invoice: {
        status: payment.invoiceEmailedAt ? 'emailed' : payment.invoiceEmailError ? 'failed' : 'pending',
        email: payment.email,
      },
    },
  })
}

// PUT /merchants/signup-draft  { email, otp, category?, step?, rechargeAmount?, form: { businessName, ... } }
// Saves the sign-up form as it is now. Needs the verified sign-up code, which this also keeps alive, so a
// merchant filling in the form slowly isn't sent back to verify again.
export async function saveMerchantSignupDraft(req, res) {
  const email = normalizeEmail(req.body.email)
  if (await Merchant.exists({ email })) throw new ApiError(409, 'A business is already registered with this email')
  await consumeOtp(email, req.body.otp, 'merchant', { keep: true, extendMinutes: MERCHANT_JOIN_SESSION_MINUTES })

  const input = req.body.form && typeof req.body.form === 'object' ? req.body.form : {}
  const form = {}
  for (const key of DRAFT_FIELDS) {
    if (typeof input[key] === 'string') form[key] = input[key].slice(0, 300)
  }
  const step = Number(req.body.step)
  const rechargeAmount = Number(req.body.rechargeAmount)
  await MerchantSignupDraft.findOneAndUpdate(
    { email },
    {
      $set: {
        form,
        ...(typeof req.body.category === 'string' && { category: req.body.category.slice(0, 100) }),
        ...(Number.isInteger(step) && step >= 0 && step <= 20 && { step }),
        ...(Number.isFinite(rechargeAmount) && rechargeAmount > 0 && { rechargeAmount }),
      },
    },
    { upsert: true },
  )
  res.json({ success: true })
}

// Creates a fresh 6-digit code for this email + account and emails it. Returns { message, otp? } —
// without an email provider, development gets the code back so the flow can be tested.
// whatsappTo: a 10-digit mobile to also send the same code to on WhatsApp. Then it's enough for either one to
// get through; only when both fail is it an error.
export async function issueOtp(email, account, { intro = 'Your verification code is:', whatsappTo } = {}) {
  const code = crypto.randomInt(100000, 1000000).toString()
  // 15 by default: the merchant form needs the code for its bank check and payment before the final submit
  const expiryMinutes = Number(process.env.OTP_EXPIRY_MINUTES) || 15

  await Otp.deleteMany({ email, account })
  await Otp.create({ email, account, code, expiresAt: new Date(Date.now() + expiryMinutes * 60 * 1000) })

  const [mailResult, whatsappResult] = await Promise.allSettled([
    sendMail({
      to: email,
      subject: `${code} is your ALEOS verification code`,
      text: `${intro} ${code}. It expires in ${expiryMinutes} minutes. If you didn't request this, you can ignore this email.`,
      html: otpEmailHtml(code, expiryMinutes, intro),
    }),
    whatsappTo ? sendWhatsappOtp(whatsappTo, code) : Promise.reject(new Error('no mobile')),
  ])
  const emailed = mailResult.status === 'fulfilled'
  const whatsapped = Boolean(whatsappTo) && whatsappResult.status === 'fulfilled'
  if (!emailed) console.error(`OTP email to ${email} failed: ${mailResult.reason?.message}`)
  if (whatsappTo && !whatsapped) console.error(`WhatsApp OTP to ${whatsappTo} failed: ${whatsappResult.reason?.message}`)

  if (!emailed && !whatsapped) {
    await Otp.deleteMany({ email, account })
    throw new ApiError(502, 'Could not send the OTP right now. Please try again in a minute.')
  }

  const where = [emailed && email, whatsapped && `WhatsApp +91 ******${whatsappTo.slice(-4)}`].filter(Boolean)
  return {
    message: `OTP sent to ${where.join(' and ')}`,
    ...(!isEmailConfigured && process.env.NODE_ENV === 'development' && { otp: code }),
  }
}

// Member login code on WhatsApp (Fast2SMS). Stored under the member's email like an emailed code (or under
// their mobile number when they have no email), so the same login check works for both — and asking for one
// replaces the other.
function issueWhatsappOtp(member) {
  return issueWhatsappCode(
    memberOtpKey(member),
    'member',
    member.mobile,
    member.email
      ? 'Could not send the OTP on WhatsApp right now. Please try again or log in with email.'
      : 'Could not send the OTP on WhatsApp right now. Please try again in a minute.',
  )
}

// A fresh 6-digit code stored under key + account, sent to this mobile on WhatsApp. Returns { message, otp? } —
// without a Fast2SMS key, development gets the code back so the flow can be tested.
async function issueWhatsappCode(
  key,
  account,
  mobile,
  failMessage = 'Could not send the OTP on WhatsApp right now. Please try again in a minute.',
) {
  const code = crypto.randomInt(100000, 1000000).toString()
  const expiryMinutes = Number(process.env.OTP_EXPIRY_MINUTES) || 15

  await Otp.deleteMany({ email: key, account })
  await Otp.create({ email: key, account, code, expiresAt: new Date(Date.now() + expiryMinutes * 60 * 1000) })

  try {
    await sendWhatsappOtp(mobile, code)
  } catch (err) {
    console.error(`WhatsApp OTP to ${mobile} failed: ${err.message}`)
    await Otp.deleteMany({ email: key, account })
    throw new ApiError(502, failMessage)
  }

  return {
    message: `OTP sent on WhatsApp to +91 ******${mobile.slice(-4)}`,
    ...(!isWhatsappConfigured && process.env.NODE_ENV === 'development' && { otp: code }),
  }
}

// POST /auth/member/join  { name, email?, mobile, address, pincode, referralCode, otp?, mobileOtp }
// mobileOtp = the code sent on WhatsApp ({ mobile, purpose: 'join' } to /auth/otp/send) — always needed.
// The email is optional; when given, otp = the code emailed to it. Without one they log in with a WhatsApp OTP
// and can add an email later from their profile.
export async function joinMember(req, res) {
  const email = String(req.body.email || '').trim() ? normalizeEmail(req.body.email) : undefined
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
  if (email && (await Member.exists({ email }))) {
    throw new ApiError(409, 'This email is already registered. Please log in.')
  }
  if (await Member.exists({ mobile })) {
    // Often a shop already made their account while giving them points
    throw new ApiError(409, 'This mobile number already has an ALEOS account. Please log in with your mobile number.')
  }

  // The WhatsApp code is checked first without using it up, so a wrong one doesn't cost them the email code too.
  // Its errors carry code 'MOBILE_OTP' so the page can tell which code was wrong.
  const mobileKey = joinMobileOtpKey(mobile)
  try {
    await consumeOtp(mobileKey, req.body.mobileOtp, 'member-mobile', { keep: true })
  } catch (err) {
    if (!(err instanceof ApiError)) throw err
    const reason = err.message === 'Invalid OTP' ? 'is incorrect' : err.message === 'OTP is required' ? 'is required' : 'has expired — please send a new one'
    throw new ApiError(err.statusCode, `The WhatsApp OTP for your mobile number ${reason}.`, 'MOBILE_OTP')
  }
  if (email) await consumeOtp(email, req.body.otp)
  await Otp.deleteMany({ email: mobileKey, account: 'member-mobile' })

  const member = await Member.create({ name, email, mobile, address, pincode, referredBy: referralCode })
  res.status(201).json({ success: true, token: signToken(member._id, 'member'), member })
}

// POST /auth/merchant/login-password  { email, password } — approved merchants only
export async function loginMerchantWithPassword(req, res) {
  const email = normalizeEmail(req.body.email)
  const merchant = await Merchant.findOne({ email }).select('+passwordHash +failedLogins +loginLockedUntil')
  if (!merchant) await throwNoMerchant(email)
  if (!merchant.hasPassword) {
    throw new ApiError(400, 'No password is set for this account yet. Log in with an email OTP, then set one.')
  }
  await merchant.verifyPassword(req.body.password)
  // Same approval rules as the OTP login, checked only after the password is right
  await findApprovedMerchant(email)
  res.json({ success: true, token: signToken(merchant._id, 'merchant'), merchant })
}

// A merchant who may reset their password: any registered merchant (pending ones too, so they have it ready
// for when they're approved) except the ALEOS master account
async function findMerchantForReset(email) {
  const merchant = await Merchant.findOne({ email })
  if (!merchant) await throwNoMerchant(email)
  if (merchant.isMaster) throw new ApiError(403, 'The ALEOS master account has no password login')
  return merchant
}

// POST /auth/merchant/reset-password  { email, otp, newPassword } — "Forgot password": the emailed code (sent with
// purpose 'merchant-reset') proves the email, then the new password replaces the old one. Doesn't log in.
export async function resetMerchantPassword(req, res) {
  const email = normalizeEmail(req.body.email)
  const found = await findMerchantForReset(email)
  // Check the new password before using up the code, so a weak one doesn't cost a new OTP
  checkPasswordRules(req.body.newPassword)
  await consumeOtp(email, req.body.otp, 'merchant')

  const merchant = await Merchant.findById(found._id).select('+passwordHash +failedLogins +loginLockedUntil')
  await merchant.setPassword(req.body.newPassword) // also clears any wrong-password lock
  await merchant.save({ validateModifiedOnly: true })
  res.json({ success: true, message: 'Password reset. You can now log in with your email and new password.' })
}

// PATCH /merchants/me/password  { currentPassword?, newPassword }
// Sets a password for the logged-in merchant. Changing an existing one needs the current password; setting the
// first one doesn't (merchants who signed up before passwords existed log in with an email OTP).
export async function setMerchantPassword(req, res) {
  const merchant = await Merchant.findById(req.user.id).select('+passwordHash +failedLogins +loginLockedUntil')
  if (!merchant) throw new ApiError(404, 'Merchant not found')
  // The ALEOS master account is opened from the admin login only
  if (merchant.isMaster) throw new ApiError(403, 'The ALEOS master account has no password login')
  if (merchant.hasPassword) {
    if (!req.body.currentPassword) throw new ApiError(400, 'Please enter your current password')
    try {
      await merchant.verifyPassword(req.body.currentPassword)
    } catch (err) {
      if (err.statusCode === 401) throw new ApiError(400, 'Current password is incorrect')
      throw err
    }
  }
  await merchant.setPassword(req.body.newPassword)
  await merchant.save({ validateModifiedOnly: true })
  res.json({ success: true, message: 'Password saved', merchant })
}

// The member a login form names: { mobile } or { email }
async function findMemberForLogin(body) {
  if (body.mobile !== undefined && !body.email) return findMemberByMobile(body.mobile)
  const member = await Member.findOne({ email: normalizeEmail(body.email) })
  if (!member) throw new ApiError(404, 'No member found with this email. Please join first.')
  return member
}

// POST /auth/member/login  { email, otp } or { mobile, otp } (code sent on WhatsApp)
export async function loginMember(req, res) {
  const member = await findMemberForLogin(req.body)
  // The code was saved under the member's email, or their mobile number if they have no email
  await consumeOtp(memberOtpKey(member), req.body.otp)
  res.json({ success: true, token: signToken(member._id, 'member'), member })
}

// POST /auth/member/login-password  { email, password } — for members who have set a password
export async function loginMemberWithPassword(req, res) {
  const email = normalizeEmail(req.body.email)
  const member = await Member.findOne({ email }).select('+passwordHash +failedLogins +loginLockedUntil')
  if (!member) throw new ApiError(404, 'No member found with this email. Please join first.')
  if (!member.hasPassword) {
    throw new ApiError(400, 'No password is set for this account yet. Log in with an OTP, then set one in your profile.')
  }
  await member.verifyPassword(req.body.password)
  res.json({ success: true, token: signToken(member._id, 'member'), member: member.toJSON() })
}

// POST /auth/member/reset-password  { email, otp, newPassword } or { mobile, otp, newPassword }
// "Forgot password": the login code (from /auth/otp/send purpose 'login') proves who they are, then the new
// password replaces the old one. Doesn't log in.
export async function resetMemberPassword(req, res) {
  const found = await findMemberForLogin(req.body)
  if (!found.email) throw new ApiError(400, 'Add an email to your account first — the password is for email login')
  // Check the new password before using up the code, so a weak one doesn't cost a new OTP
  checkPasswordRules(req.body.newPassword)
  await consumeOtp(memberOtpKey(found), req.body.otp)

  const member = await Member.findById(found._id).select('+passwordHash +failedLogins +loginLockedUntil')
  await member.setPassword(req.body.newPassword)
  await member.save({ validateModifiedOnly: true })
  res.json({ success: true, message: 'Password reset. You can now log in with your email and new password.' })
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
