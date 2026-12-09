import mongoose from 'mongoose'

// Points that lapsed because they weren't used within 60 days of being credited. One record per expired entry
// (Transaction); shows in the member's points ledger as "Points expired" on the day they lapsed.
const pointsExpirySchema = new mongoose.Schema(
  {
    member: { type: mongoose.Schema.Types.ObjectId, ref: 'Member', required: true },
    // The credit (purchase points / referral bonus) that expired
    transaction: { type: mongoose.Schema.Types.ObjectId, ref: 'Transaction', required: true },
    shopName: { type: String, trim: true },
    points: { type: Number, required: true, min: 1 },
    // When the points lapsed (the credit's expiry date), not when the sweep happened to notice
    date: { type: Date, required: true },
    memberPointsAfter: { type: Number, min: 0 },
  },
  { timestamps: true },
)

pointsExpirySchema.index({ member: 1, date: -1 })

export default mongoose.model('PointsExpiry', pointsExpirySchema)
