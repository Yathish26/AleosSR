import mongoose from 'mongoose'

// Sign-up wallet recharge choices (₹, 1 point per ₹1) until the admin changes them, and the limits on them
export const DEFAULT_SIGNUP_RECHARGE_OPTIONS = [1000, 2000, 3000]
export const SIGNUP_RECHARGE_MIN = 1000
export const SIGNUP_RECHARGE_MAX = 1000000
export const SIGNUP_RECHARGE_MAX_OPTIONS = 6

// Reimbursement claim limits until the admin changes them (points; 1 point = ₹1 before the deduction)
export const DEFAULT_CLAIM_MIN_POINTS = 10000
export const DEFAULT_CLAIM_DAILY_LIMIT = 15000
export const CLAIM_LIMIT_MAX = 10000000

// App-wide settings the admin can change from the admin dashboard. There is only ever one document.
const settingSchema = new mongoose.Schema(
  {
    key: { type: String, default: 'app', unique: true },
    // % kept from every merchant withdrawal (marketing reimbursement claim): 5% of 1,000 points = ₹50 fee,
    // ₹950 sent to the bank
    withdrawalFeePercent: {
      type: Number,
      default: 5,
      min: [0, 'Withdrawal fee cannot be negative'],
      max: [100, 'Withdrawal fee cannot be more than 100%'],
    },
    // GST charged on the withdrawal fee (not on the whole claim), when switched on: at 5% fee and 18% GST,
    // 10,000 points → ₹500 fee + ₹90 GST = ₹590 deducted, ₹9,410 to the bank
    withdrawalGstEnabled: { type: Boolean, default: false },
    withdrawalGstPercent: {
      type: Number,
      default: 18,
      min: [0, 'GST cannot be negative'],
      max: [100, 'GST cannot be more than 100%'],
    },
    // Marketing reimbursement claims: each claim must be at least claimMinPoints, and a merchant can claim at most
    // claimDailyLimit points per day (IST) in total. Pending and settled claims count; rejected ones don't.
    claimMinPoints: {
      type: Number,
      default: DEFAULT_CLAIM_MIN_POINTS,
      min: [1, 'Minimum claim must be at least 1 point'],
    },
    claimDailyLimit: {
      type: Number,
      default: DEFAULT_CLAIM_DAILY_LIMIT,
      min: [1, 'Daily claim limit must be at least 1 point'],
    },
    // Amounts a new merchant can pick from when loading their wallet at sign-up (₹1 = 1 point), lowest first
    signupRechargeOptions: { type: [Number], default: () => [...DEFAULT_SIGNUP_RECHARGE_OPTIONS] },
  },
  { timestamps: true },
)

const Setting = mongoose.model('Setting', settingSchema)
export default Setting

// The settings document, created with defaults the first time
export function getSettings() {
  return Setting.findOneAndUpdate({ key: 'app' }, { $setOnInsert: { key: 'app' } }, { upsert: true, returnDocument: 'after' })
}

// GST % charged on the withdrawal fee right now: 0 when the admin has it switched off
export function withdrawalGstPercentOf(settings) {
  return settings?.withdrawalGstEnabled ? (settings.withdrawalGstPercent ?? 0) : 0
}

// The sign-up recharge choices, falling back to the defaults if none are saved
export function signupRechargeOptionsOf(settings) {
  const options = settings?.signupRechargeOptions
  return options?.length ? [...options] : [...DEFAULT_SIGNUP_RECHARGE_OPTIONS]
}
