import crypto from 'node:crypto'
import mongoose from 'mongoose'
import { passwordPlugin } from '../utils/password.js'

// e.g. "ALE7K3QX" — what members share to invite others
function generateReferralCode() {
  return 'ALE' + crypto.randomBytes(4).toString('base64url').replace(/[-_]/g, 'X').slice(0, 5).toUpperCase()
}

const memberSchema = new mongoose.Schema(
  {
    // Empty for a member a merchant added; they fill it in after logging in
    name: { type: String, trim: true, default: '' },
    // Not set for a member a merchant added by mobile number — they can add one later from their profile.
    // Unique when set (index below skips members without one).
    email: {
      type: String,
      trim: true,
      lowercase: true,
      match: [/^\S+@\S+\.\S+$/, 'Please enter a valid email'],
    },
    // Not set for a member a merchant added by email (unique index below skips those)
    mobile: { type: String, match: [/^\d{10}$/, 'Mobile must be a 10-digit number'] },
    address: { type: String, trim: true },
    pincode: { type: String, trim: true, match: [/^\d{6}$/, 'Pincode must be a 6-digit number'] },
    referralCode: { type: String, unique: true, default: generateReferralCode },
    // Referral code used when this member joined: a member's code, or a merchant's Merchant ID
    // (also the Merchant ID for a member a merchant added while giving points)
    referredBy: { type: String, uppercase: true, trim: true },
    // Set when a merchant created this member while giving them points
    createdByMerchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant' },
    totalPoints: { type: Number, default: 0, min: 0 },
    totalSpent: { type: Number, default: 0, min: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
)

// Every member needs at least one way to log in: an email or a mobile number
memberSchema.pre('validate', function requireEmailOrMobile() {
  if (!this.email) this.email = undefined // '' would clash in the unique index
  if (!this.email && !this.mobile) this.invalidate('mobile', 'A mobile number or an email is required')
})

// Optional login password (hashed), for logging in with mobile or email + password alongside the OTP logins
memberSchema.plugin(passwordPlugin)

memberSchema.index({ referredBy: 1 })
// Emails and mobile numbers stay unique, but any number of members may have none
memberSchema.index({ email: 1 }, { unique: true, partialFilterExpression: { email: { $type: 'string' } } })
memberSchema.index({ mobile: 1 }, { unique: true, partialFilterExpression: { mobile: { $type: 'string' } } })

const Member = mongoose.model('Member', memberSchema)
export default Member

// Key the member's login codes are stored under: their email, or their mobile number when they have no email
export function memberOtpKey(member) {
  return member.email || `mobile:${member.mobile}`
}

// Older databases have plain unique indexes on email and mobile, which allow only ONE member without one.
// Swap them for the ones above. Safe to run on every start: it does nothing once the indexes are updated.
export async function ensureMemberIndexes() {
  const indexes = await Member.collection.indexes().catch(() => []) // collection may not exist yet
  for (const [field, label] of [['email', 'an email'], ['mobile', 'a mobile number']]) {
    if (indexes.some((i) => i.name === `${field}_1` && !i.partialFilterExpression)) {
      await Member.collection.dropIndex(`${field}_1`)
      console.log(`Members: replaced the ${field} index so members without ${label} are allowed`)
    }
  }
  await Member.createIndexes()
}
