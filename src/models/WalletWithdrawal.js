import mongoose from 'mongoose'

// A merchant claiming marketing reimbursement: cashing points out of their wallet to their bank account.
// 1 point = ₹1 minus the admin's withdrawal fee %, at most 5,000 points a day.
//
// It starts as a request (status 'pending'): the points stay in the wallet but are held (Merchant.walletOnHold), so
// they can't be given out meanwhile. The admin then settles it from the Payouts section ('paid' — the points
// leave the wallet) or rejects it ('rejected' — the hold is released). The merchant is emailed either way.
// Withdrawals from before requests existed were paid straight away and are stored as 'paid'.
const walletWithdrawalSchema = new mongoose.Schema(
  {
    merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant', required: true },
    points: { type: Number, required: true, min: 1 },
    // Admin-set withdrawal fee at the time: fee = points × feePercent, amount = points − fee
    feePercent: { type: Number, default: 0, min: 0 },
    fee: { type: Number, default: 0, min: 0 },
    // GST on the fee at the time (0 when the admin had it off): gst = fee × gstPercent
    gstPercent: { type: Number, default: 0, min: 0 },
    gst: { type: Number, default: 0, min: 0 },
    amount: { type: Number, required: true, min: 0 }, // ₹ to send to the bank = points − fee − gst
    // Where to send it, copied at the time so later bank changes don't rewrite history
    bankName: { type: String },
    ifsc: { type: String },
    accountLast4: { type: String },
    // Full account details for the admin making the transfer
    accountHolderName: { type: String },
    accountNumber: { type: String },
    // Wallet balance right after the points left (set when settled)
    walletBalanceAfter: { type: Number, min: 0 },
    status: { type: String, enum: ['pending', 'paid', 'rejected'], default: 'pending' },
    mode: { type: String, enum: ['dummy', 'razorpay', 'manual'], default: 'manual' },
    // Bank transfer reference (UTR) entered by the admin when settling
    reference: { type: String, trim: true },
    paidAt: { type: Date },
    rejectedAt: { type: Date },
    rejectionReason: { type: String, trim: true },
    // The admin who settled or rejected it — their login username (admins sign in with a username, not an account id)
    reviewedBy: { type: String, trim: true },
  },
  { timestamps: true },
)

walletWithdrawalSchema.index({ merchant: 1, createdAt: -1 })
walletWithdrawalSchema.index({ status: 1, createdAt: -1 })

export default mongoose.model('WalletWithdrawal', walletWithdrawalSchema)
