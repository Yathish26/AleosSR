import Member from '../models/Member.js'
import PointsExpiry from '../models/PointsExpiry.js'
import Redemption from '../models/Redemption.js'
import Transaction from '../models/Transaction.js'
import ApiError from '../utils/ApiError.js'
import { consumeOtp, issueOtp } from './auth.controller.js'
import { expirePoints, isPointsExpiryEnabled, nextPointsExpiry, POINTS_VALID_DAYS } from '../utils/pointsExpiry.js'

// The logged-in member, with any points past their 60 days already taken off
async function getCurrentMember(req) {
  if (!(await Member.exists({ _id: req.user.id }))) throw new ApiError(404, 'Member not found')
  await expirePoints(req.user.id)
  return Member.findById(req.user.id)
}

// What the dashboard shows about expiry: { enabled, validDays, next: { points, date } | null }
export async function pointsExpirySummary(member) {
  const enabled = isPointsExpiryEnabled()
  return { enabled, validDays: POINTS_VALID_DAYS, next: enabled ? await nextPointsExpiry(member._id) : null }
}

// GET /members/me
export async function getMe(req, res) {
  const member = await getCurrentMember(req)
  res.json({ success: true, member, pointsExpiry: await pointsExpirySummary(member) })
}

// PATCH /members/me  { name?, mobile?, address?, pincode? }
// The name can only be set once — for members a merchant added by email, who start without one.
// Mobile, address and pincode can be changed any time. Email is a login and stays fixed once set (a member
// without one adds it with PATCH /members/me/email).
export async function updateMe(req, res) {
  const member = await getCurrentMember(req)
  if (req.body.name !== undefined) {
    if (member.name) throw new ApiError(400, "Your name is already set and can't be changed")
    const name = String(req.body.name).trim()
    if (!name) throw new ApiError(400, 'Name is required')
    member.name = name
  }
  // Contact details the member can change any time from "Edit Profile"
  if (req.body.mobile !== undefined) {
    const mobile = String(req.body.mobile).trim()
    if (!/^\d{10}$/.test(mobile)) throw new ApiError(400, 'Please enter a valid 10-digit mobile number')
    if (mobile !== member.mobile && (await Member.exists({ mobile, _id: { $ne: member._id } }))) {
      throw new ApiError(409, 'This mobile number is already registered')
    }
    member.mobile = mobile
  }
  if (req.body.address !== undefined) {
    const address = String(req.body.address).trim()
    if (!address) throw new ApiError(400, 'Address is required')
    member.address = address
  }
  if (req.body.pincode !== undefined) {
    const pincode = String(req.body.pincode).trim()
    if (!/^\d{6}$/.test(pincode)) throw new ApiError(400, 'Please enter a valid 6-digit pincode')
    member.pincode = pincode
  }
  await member.save()
  res.json({ success: true, member })
}

function normalizeNewEmail(value) {
  const email = String(value || '').trim().toLowerCase()
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new ApiError(400, 'Please enter a valid email')
  return email
}

// The email this member wants to add, once it's checked that no one else has it
async function checkEmailToAdd(member, value) {
  if (member.email) throw new ApiError(400, 'Your account already has an email')
  const email = normalizeNewEmail(value)
  if (await Member.exists({ email })) throw new ApiError(409, 'This email is already registered to another account')
  return email
}

// POST /members/me/email/otp  { email } — emails a code to the address a member without an email wants to add
export async function sendEmailOtp(req, res) {
  const member = await getCurrentMember(req)
  const email = await checkEmailToAdd(member, req.body.email)
  res.json({
    success: true,
    ...(await issueOtp(email, 'member-email', { intro: 'Your code to add this email to your ALEOS account is:' })),
  })
}

// PATCH /members/me/email  { email, otp } — adds the email (proved by the code) so they can also log in with it
export async function setMyEmail(req, res) {
  const member = await getCurrentMember(req)
  const email = await checkEmailToAdd(member, req.body.email)
  await consumeOtp(email, req.body.otp, 'member-email')
  member.email = email
  try {
    await member.save()
  } catch (err) {
    if (err.code === 11000) throw new ApiError(409, 'This email is already registered to another account')
    throw err
  }
  res.json({ success: true, message: 'Email added. You can now log in with it too.', member })
}

// PATCH /members/me/password  { currentPassword?, newPassword }
// For logging in with email + password. Needs an email on the account; changing an existing password needs the
// current one (forgot it? /auth/member/reset-password with a login OTP).
export async function setMyPassword(req, res) {
  const member = await Member.findById(req.user.id).select('+passwordHash +failedLogins +loginLockedUntil')
  if (!member) throw new ApiError(404, 'Member not found')
  if (!member.email) throw new ApiError(400, 'Add your email first — the password is for logging in with email')
  if (member.hasPassword) {
    if (!req.body.currentPassword) throw new ApiError(400, 'Please enter your current password')
    try {
      await member.verifyPassword(req.body.currentPassword)
    } catch (err) {
      if (err.statusCode === 401) throw new ApiError(400, 'Current password is incorrect')
      throw err
    }
  }
  await member.setPassword(req.body.newPassword)
  await member.save({ validateModifiedOnly: true })
  res.json({ success: true, message: 'Password saved', member: member.toJSON() })
}

// GET /members/me/transactions
export async function getMyTransactions(req, res) {
  const transactions = await Transaction.find({ member: req.user.id }).sort({ date: -1 })
  res.json({ success: true, count: transactions.length, transactions })
}

// GET /members/me/passbook?page=1&limit=20 — points earned (credit) and used at shops (debit), newest first, with
// the balance after each. The balance is worked backwards from today's points, so page 1 always ends on the real
// number and every later page carries on from where the previous one stopped.
export async function getMyPassbook(req, res) {
  const member = await getCurrentMember(req)
  res.json({ success: true, ...(await buildMemberPassbook(member, req.query)) })
}

// One page of a member's points ledger — shared by the member's own dashboard and the admin member profile.
// query: { page, limit } (as strings from the URL is fine)
export async function buildMemberPassbook(member, query = {}) {
  const limit = Math.min(100, Math.max(1, Number(query.limit) || 20))
  const page = Math.max(1, Math.floor(Number(query.page)) || 1)
  const skip = (page - 1) * limit

  const earnedFilter = { member: member._id, pointsEarned: { $gt: 0 } }
  const usedFilter = { member: member._id }
  const expiredFilter = { member: member._id }

  // The newest skip+limit rows of each kind are enough to know both this page and everything newer than it
  const [earned, used, expired, earnedCount, usedCount, expiredCount] = await Promise.all([
    Transaction.find(earnedFilter).sort({ date: -1 }).limit(skip + limit),
    Redemption.find(usedFilter).sort({ createdAt: -1 }).limit(skip + limit),
    PointsExpiry.find(expiredFilter).sort({ date: -1 }).limit(skip + limit),
    Transaction.countDocuments(earnedFilter),
    Redemption.countDocuments(usedFilter),
    PointsExpiry.countDocuments(expiredFilter),
  ])
  const total = earnedCount + usedCount + expiredCount
  const now = new Date()
  const expiryOn = isPointsExpiryEnabled()

  const entries = [
    ...earned.map((t) => ({
      id: `earn-${t._id}`,
      date: t.date,
      type: t.kind === 'referral' ? 'Referral bonus' : 'Points earned',
      shopName: t.shopName,
      details:
        t.kind === 'referral'
          ? 'Someone you referred shopped here'
          : `₹${t.purchaseAmount.toLocaleString('en-IN')} purchase`,
      credit: t.pointsEarned,
      // Expiry of these points (only once expiry is on and the entry has a date):
      // expiresAt, pointsLeft (still usable), expiredPoints, and
      // status 'active' (some left) | 'used' (all spent) | 'expired' (some lapsed, none left)
      ...(expiryOn &&
        t.expiresAt && {
          expiresAt: t.expiresAt,
          pointsLeft: t.pointsLeft ?? 0,
          expiredPoints: t.expiredPoints ?? 0,
          status:
            (t.pointsLeft ?? 0) > 0 && t.expiresAt > now ? 'active' : (t.expiredPoints ?? 0) > 0 ? 'expired' : 'used',
        }),
    })),
    ...used.map((r) => ({
      id: `used-${r._id}`,
      date: r.createdAt,
      type: 'Points used',
      shopName: r.shopName,
      details: 'Redeemed at the shop',
      debit: r.points,
    })),
    ...expired.map((x) => ({
      id: `expired-${x._id}`,
      date: x.date,
      type: 'Points expired',
      shopName: x.shopName,
      details: `Not used within ${POINTS_VALID_DAYS} days`,
      debit: x.points,
    })),
  ]
    .sort((a, b) => new Date(b.date) - new Date(a.date))
    .slice(0, skip + limit)

  // Walk back from today's balance through every newer entry, then through this page
  let balance = member.totalPoints ?? 0
  for (const entry of entries) {
    entry.balanceAfter = balance
    balance += (entry.debit || 0) - (entry.credit || 0)
  }

  return {
    totalPoints: member.totalPoints ?? 0,
    pointsExpiry: await pointsExpirySummary(member),
    entries: entries.slice(skip),
    page,
    limit,
    total,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  }
}

// GET /members/me/referrals
export async function getMyReferrals(req, res) {
  const member = await getCurrentMember(req)
  const referrals = await Member.find({ referredBy: member.referralCode }).select('name createdAt')
  res.json({ success: true, count: referrals.length, referrals })
}
