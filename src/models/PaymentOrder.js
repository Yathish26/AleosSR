import mongoose from 'mongoose'

// A Razorpay order waiting to be paid: made when the merchant clicks Pay, before Checkout opens.
// When the payment is verified it turns into a WalletPayment (status 'paid', walletPayment set). Kept apart
// from WalletPayment so unpaid orders never show up in history, the passbook or totals.
const paymentOrderSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ['signup', 'recharge'], required: true },
    email: { type: String, required: true, lowercase: true, index: true },
    // Set for a recharge (the logged-in merchant); empty for a sign-up
    merchant: { type: mongoose.Schema.Types.ObjectId, ref: 'Merchant' },
    // The price worked out when the order was made — the same fields WalletPayment keeps
    rechargeAmount: { type: Number, required: true, min: 0 },
    convenienceFee: { type: Number, default: 0, min: 0 },
    gst: { type: Number, default: 0, min: 0 },
    amount: { type: Number, required: true, min: 0 },
    points: { type: Number, required: true, min: 0 },
    // Sign-up only: business name and address typed on the form, for the invoice's Bill To
    billingName: { type: String, trim: true, maxlength: 200 },
    billingAddress: { type: String, trim: true, maxlength: 500 },
    razorpayOrderId: { type: String, required: true, unique: true },
    status: { type: String, enum: ['created', 'paid'], default: 'created' },
    razorpayPaymentId: { type: String },
    walletPayment: { type: mongoose.Schema.Types.ObjectId, ref: 'WalletPayment' },
  },
  { timestamps: true },
)

export default mongoose.model('PaymentOrder', paymentOrderSchema)
