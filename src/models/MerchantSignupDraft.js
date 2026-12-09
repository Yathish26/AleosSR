import mongoose from 'mongoose'

// A merchant sign-up that was started but not submitted yet: what the form had and which step it was on.
// Saved once the email is verified (only someone who has the email's OTP can read or change it), so a merchant
// who refreshes, closes the tab, or paid and didn't press Submit can carry on where they left off.
// Deleted when the registration goes through; removed automatically after DRAFT_DAYS without changes.
export const DRAFT_DAYS = 30

// Form fields kept in a draft — the same names the sign-up page and /merchants/register use.
// No password: it's only ever sent with the final submit.
export const DRAFT_FIELDS = [
  'businessName',
  'ownerName',
  'mobile',
  'address',
  'city',
  'state',
  'pincode',
  'googleBusinessLink',
  'discountPercent',
  'tradeLicense',
  'fssaiNumber',
  'aadhaarNumber',
  'panNumber',
  'bankName',
  'accountHolderName',
  'ifsc',
  'accountNumber',
]

const merchantSignupDraftSchema = new mongoose.Schema(
  {
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    category: { type: String, trim: true },
    step: { type: Number, default: 0, min: 0, max: 20 },
    // Sign-up recharge amount picked on the last step
    rechargeAmount: { type: Number, min: 0 },
    form: { type: Object, default: {} },
  },
  { timestamps: true, minimize: false },
)

merchantSignupDraftSchema.index({ updatedAt: 1 }, { expireAfterSeconds: DRAFT_DAYS * 24 * 60 * 60 })

export default mongoose.model('MerchantSignupDraft', merchantSignupDraftSchema)
