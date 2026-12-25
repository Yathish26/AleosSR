// All API routes in one place. They're mounted at the root (see app.js), e.g. GET /health.
// The logic for each route lives in the matching file in src/controllers/.
import { Router } from 'express'
import mongoose from 'mongoose'
import {
  createSalesPerson,
  deleteMember,
  deleteSalesPerson,
  getAdminSettings,
  getMember,
  getMemberPassbook,
  getStats,
  listMembers,
  listPaymentOrders,
  listSalesPersons,
  updateAdminSettings,
} from '../controllers/admin.controller.js'
import {
  adminLogin,
  joinMember,
  loginMember,
  loginMemberWithPassword,
  loginMerchant,
  loginMerchantWithPassword,
  resetMemberPassword,
  resetMerchantPassword,
  saveMerchantSignupDraft,
  sendOtp,
  setMerchantPassword,
  verifyOtp,
} from '../controllers/auth.controller.js'
import {
  getMe,
  getMyPassbook as getMyMemberPassbook,
  getMyReferrals,
  getMyTransactions,
  sendEmailOtp,
  setMyEmail,
  setMyPassword,
  updateMe,
} from '../controllers/member.controller.js'
import {
  getCategories,
  getMasterMerchantForAdmin,
  getMerchantProfile,
  getMyMerchant,
  getMyMerchantTransactions,
  getMyWalletPayments,
  getMyMerchantReferrals,
  getMyPassbook,
  getMyRedemptions,
  getMyWithdrawals,
  issuePoints,
  listMerchants,
  paySignupFee,
  lookupCustomer,
  openMasterMerchantSession,
  rechargeWallet,
  redeemPoints,
  registerMerchant,
  updateMerchantStatus,
  updateMyBank,
  updateMyMerchant,
  updateMySocials,
  verifyRecharge,
  verifySignupPayment,
  withdrawPoints,
} from '../controllers/merchant.controller.js'
import { getLegalPage, saveLegalPage } from '../controllers/legal.controller.js'
import { approvePayout, listPayouts, rejectPayout } from '../controllers/payout.controller.js'
import { createTransaction, deleteTransaction, listTransactions } from '../controllers/transaction.controller.js'
import { razorpayWebhook } from '../controllers/webhook.controller.js'
import { protect } from '../middleware/auth.js'
import version from '../version.js'

const router = Router()

// protect('member') / protect('merchant') / protect('admin') = must send "Authorization: Bearer <token>" from that kind of login
const memberOnly = protect('member')
const merchantOnly = protect('merchant')
const adminOnly = protect('admin')

// ---------- Health (public) ----------
router.get('/health', (req, res) => {
  res.json({
    success: true,
    status: 'ok',
    db: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected',
    uptime: process.uptime(),
    version
  })
})

// ---------- Webhooks (called by Razorpay; checked by signature, not login) ----------
router.post('/webhooks/razorpay', razorpayWebhook) // payment.authorized / payment.captured / order.paid -> credits the order once

// ---------- Auth (public) ----------
router.post('/auth/otp/send', sendOtp) //            { email, purpose: 'join' | 'login' | 'merchant-join' | 'merchant-login' | 'merchant-reset' } -> emails a 6-digit OTP
router.post('/auth/otp/verify', verifyOtp) //        { email, otp, purpose: 'merchant-join' } — checks the code (not used up) at the start of merchant sign-up -> { draft, payment } to resume
router.put('/merchants/signup-draft', saveMerchantSignupDraft) // { email, otp, category?, step?, rechargeAmount?, form } — saves sign-up progress
router.post('/auth/member/join', joinMember) //      { name, email?, mobile, address, pincode, referralCode (member code or Merchant ID), otp? (with email), mobileOtp } — mobileOtp comes on WhatsApp ({ mobile, purpose: 'join' } to /auth/otp/send)
router.post('/auth/member/login', loginMember) //    { email, otp } or { mobile, otp } — mobile code comes on WhatsApp ({ mobile, purpose: 'login' } to /auth/otp/send)
router.post('/auth/member/login-password', loginMemberWithPassword) // { email | mobile, password } — members who set a password
router.post('/auth/member/reset-password', resetMemberPassword) // { email | mobile, otp, newPassword } — code from /auth/otp/send purpose 'login'
router.post('/auth/merchant/login', loginMerchant) // { email, otp } — approved merchants only
router.post('/auth/merchant/login-password', loginMerchantWithPassword) // { email, password } — approved merchants only
router.post('/auth/merchant/reset-password', resetMerchantPassword) // { email, otp, newPassword } — code from /auth/otp/send purpose 'merchant-reset'
router.post('/auth/admin/login', adminLogin) //      { username, password }

// ---------- Legal pages (public) ----------
router.get('/legal/:key', getLegalPage) // key: member-terms | merchant-terms | privacy -> { page } (null = never saved)

// ---------- Merchants (public) ----------
router.get('/merchants/categories', getCategories) // also { signupRechargeOptions } set by the admin
router.post('/merchants/signup-payment', paySignupFee) // { email, otp, rechargeAmount?, mobile? } -> { checkout } (Razorpay) or { payment } (DUMMY / already paid)
router.post('/merchants/signup-payment/verify', verifySignupPayment) // { email, razorpay_order_id, razorpay_payment_id, razorpay_signature } -> { payment }
router.post('/merchants/register', registerMerchant) // { businessName, ..., panNumber?, password, signupPaymentId, otp } — no bank details (added later from the dashboard)

// ---------- Merchant (logged-in merchant) ----------
router.get('/merchants/me', merchantOnly, getMyMerchant)
router.patch('/merchants/me', merchantOnly, updateMyMerchant) // { discountPercent }
router.patch('/merchants/me/password', merchantOnly, setMerchantPassword) // { currentPassword?, newPassword }
router.patch('/merchants/me/socials', merchantOnly, updateMySocials) // { facebookUrl, instagramUrl } — optional, '' removes
router.patch('/merchants/me/bank', merchantOnly, updateMyBank) // { bankName, accountHolderName, ifsc, accountNumber } — where reimbursement claims are paid
router.get('/merchants/me/transactions', merchantOnly, getMyMerchantTransactions)
router.post('/merchants/me/transactions', merchantOnly, issuePoints) // { mobile, purchaseAmount, email? } — new number: account made from the mobile alone (email optional), points added
router.get('/merchants/me/wallet/payments', merchantOnly, getMyWalletPayments)
router.post('/merchants/me/wallet/recharge', merchantOnly, rechargeWallet) // { rechargeAmount } — min ₹1,000 -> { checkout } (Razorpay) or { payment } (DUMMY)
router.post('/merchants/me/wallet/recharge/verify', merchantOnly, verifyRecharge) // { razorpay_order_id, razorpay_payment_id, razorpay_signature }
router.get('/merchants/me/customers', merchantOnly, lookupCustomer) // ?mobile= (or ?email=) -> { name, email, mobile, totalPoints }
router.get('/merchants/me/redemptions', merchantOnly, getMyRedemptions)
router.get('/merchants/me/passbook', merchantOnly, getMyPassbook) // ?limit=200 — every wallet credit/debit with balance
router.get('/merchants/me/referrals', merchantOnly, getMyMerchantReferrals) // members who joined with the Merchant ID
router.post('/merchants/me/redemptions', merchantOnly, redeemPoints) // { email, points, otp? } — 202 { otpRequired } first
router.get('/merchants/me/wallet/withdrawals', merchantOnly, getMyWithdrawals)
router.post('/merchants/me/wallet/withdraw', /* { points } — creates a pending payout request, points held */merchantOnly, withdrawPoints) // { points } — 1 pt = ₹1, max 5,000/day, DUMMY payout

// ---------- Member (logged-in member) ----------
router.get('/members/me', memberOnly, getMe)
router.patch('/members/me', memberOnly, updateMe) //    { name?, mobile?, address?, pincode? } — name only while the member has none yet
router.post('/members/me/email/otp', memberOnly, sendEmailOtp) // { email } — code to the email a member without one wants to add
router.patch('/members/me/email', memberOnly, setMyEmail) // { email, otp } — adds it (then email OTP / password login work too)
router.patch('/members/me/password', memberOnly, setMyPassword) // { currentPassword?, newPassword } — for mobile or email + password login
router.get('/members/me/transactions', memberOnly, getMyTransactions)
router.get('/members/me/passbook', memberOnly, getMyMemberPassbook) // ?page=1&limit=20 — points earned and used, with balance
router.get('/members/me/referrals', memberOnly, getMyReferrals)

// ---------- Admin (logged-in admin) ----------
router.get('/admin/stats', adminOnly, getStats)
router.get('/admin/settings', adminOnly, getAdminSettings)
router.patch('/admin/settings', adminOnly, updateAdminSettings) // { withdrawalFeePercent?, signupRechargeOptions? }
router.put('/admin/legal/:key', adminOnly, saveLegalPage) // { title, effectiveDate?, appliesTo?, body } — edit Member/Merchant Terms or Privacy Policy
router.get('/admin/members', adminOnly, listMembers) // ?search=&page=&limit=
router.get('/admin/members/:id', adminOnly, getMember) // details, totals, referrer and referrals for the profile page
router.get('/admin/members/:id/passbook', adminOnly, getMemberPassbook) // ?page=1&limit=20 — the member's points ledger
router.delete('/admin/members/:id', adminOnly, deleteMember)
router.get('/admin/merchants', adminOnly, listMerchants) // ?status=pending&search=&page=1&limit=20
router.get('/admin/merchants/:id', adminOnly, getMerchantProfile) // full details + activity for the profile page
router.get('/admin/master-merchant', adminOnly, getMasterMerchantForAdmin) // the company's ALEOS merchant account
router.post('/admin/master-merchant/session', adminOnly, openMasterMerchantSession) // -> merchant token for it
router.patch('/admin/merchants/:id/status', adminOnly, updateMerchantStatus) // { status: 'approved' | 'rejected' }
router.get('/admin/payouts', adminOnly, listPayouts) // ?status=pending|paid|rejected&page=1&limit=20 — merchants' reimbursement claims
router.post('/admin/payouts/:id/approve', adminOnly, approvePayout) // { reference? } — settle: points leave the wallet, merchant emailed
router.post('/admin/payouts/:id/reject', adminOnly, rejectPayout) // { reason } — hold released, merchant emailed
router.get('/admin/payment-orders', adminOnly, listPaymentOrders) // ?status=paid|created&search=&page=1&limit=20 — Razorpay orders + who paid
router.get('/admin/sales-persons', adminOnly, listSalesPersons) // ?search=&page=1&limit=20
router.post('/admin/sales-persons', adminOnly, createSalesPerson) // { name, mobile }
router.delete('/admin/sales-persons/:id', adminOnly, deleteSalesPerson)

// ---------- Transactions / points (logged-in admin) ----------
router.get('/transactions', adminOnly, listTransactions) // ?memberId=
router.post('/transactions', adminOnly, createTransaction) // { mobile, shopName, purchaseAmount, pointsEarned? }
router.delete('/transactions/:id', adminOnly, deleteTransaction)

export default router
