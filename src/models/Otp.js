import mongoose from 'mongoose'

const otpSchema = new mongoose.Schema({
  // The email the code was sent to — or "mobile:<number>" for a member without an email (code sent on WhatsApp)
  email: { type: String, required: true, lowercase: true, index: true },
  // Kept separate so a code sent for a member login can't be used for a merchant login on the same email.
  // 'reward' = code a new customer gives a merchant so the merchant can add them and give them points.
  // 'redeem' = code a member gives a merchant to approve using their points at that shop.
  // 'member-email' = code a logged-in member gets at a new email address, to add it to their account.
  // 'member-mobile' = WhatsApp code that proves the mobile number when joining as a member (email is "mobile:<number>").
  account: {
    type: String,
    enum: ['member', 'merchant', 'reward', 'redeem', 'member-email', 'member-mobile'],
    default: 'member',
  },
  code: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  // MongoDB TTL index removes the document once expiresAt passes
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
})

export default mongoose.model('Otp', otpSchema)
