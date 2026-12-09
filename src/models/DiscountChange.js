import mongoose from 'mongoose'

// A merchant changing their discount %. Each change costs a fixed number of points from the wallet, so it shows
// in the merchant's passbook.
const discountChangeSchema = new mongoose.Schema(
  {
    merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true },
    fromPercent: { type: Number, required: true },
    toPercent: { type: Number, required: true },
    points: { type: Number, required: true, min: 0 }, // fee taken from the wallet
    walletBalanceAfter: { type: Number, min: 0 },
  },
  { timestamps: true },
)

discountChangeSchema.index({ merchant: 1, createdAt: -1 })

export default mongoose.model('DiscountChange', discountChangeSchema)
