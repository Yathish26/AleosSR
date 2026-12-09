import Member from '../models/Member.js'
import PointsExpiry from '../models/PointsExpiry.js'
import Transaction from '../models/Transaction.js'
import { escapeHtml } from './html.js'
import { memberLoginLink, sendMail } from './mailer.js'

// DD/MM/YYYY in IST, as the Terms write points validity dates
export const formatDMY = (d) =>
  new Date(d).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: '2-digit', month: '2-digit', year: 'numeric' })

// Member points are valid for this many days from the day they're credited (Terms: "valid for sixty (60) days
// from the date of credit"). Each credit — purchase points, referral bonus, admin-added points — is its own
// batch with its own expiry date: 100 points earned today expire 60 days from today, points earned tomorrow
// 60 days from tomorrow.
export const POINTS_VALID_DAYS = 60
const DAY_MS = 24 * 60 * 60 * 1000
// How often the server sweeps for points past their date
const SWEEP_EVERY_MS = 60 * 60 * 1000

// Expiry only happens once POINTS_EXPIRY_ENABLED=true is in .env. Until then nothing lapses (new credits still
// get their dates, so switching it on later works the same).
export const isPointsExpiryEnabled = () => process.env.POINTS_EXPIRY_ENABLED?.trim().toLowerCase() === 'true'

// Fields for a new credit of `points` on `date`
export function pointsLotFields(points, date = new Date()) {
  return { expiresAt: new Date(new Date(date).getTime() + POINTS_VALID_DAYS * DAY_MS), pointsLeft: points }
}

// Takes `points` off a member's balance, never below 0, and returns how many were actually taken and the balance
// after. Retries if the balance changed in the meantime (a purchase or redemption at the same moment).
async function takeFromBalance(memberId, points) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const member = await Member.findById(memberId).select('totalPoints')
    if (!member) return { taken: 0, after: 0 }
    const current = member.totalPoints ?? 0
    const taken = Math.min(points, current)
    if (taken === 0) return { taken: 0, after: current }
    const res = await Member.updateOne({ _id: memberId, totalPoints: current }, { $inc: { totalPoints: -taken } })
    if (res.modifiedCount === 1) return { taken, after: current - taken }
  }
  throw new Error(`could not update the points of member ${memberId}`)
}

// Lapses one credit whose date has passed: its unused points come off the member's balance and a "Points expired"
// record is written. Safe if two servers sweep at once — only one of them gets the points.
async function expireLot(lot) {
  const points = lot.pointsLeft
  const claimed = await Transaction.updateOne(
    { _id: lot._id, pointsLeft: points, expiresAt: { $lte: new Date() } },
    { $set: { pointsLeft: 0 }, $inc: { expiredPoints: points } },
  )
  if (claimed.modifiedCount !== 1) return 0 // used or expired by someone else just now
  const { taken, after } = await takeFromBalance(lot.member, points)
  if (taken > 0) {
    await PointsExpiry.create({
      member: lot.member,
      transaction: lot._id,
      shopName: lot.shopName,
      points: taken,
      date: lot.expiresAt,
      memberPointsAfter: after,
    })
  }
  return taken
}

// Lapses every credit past its date — for one member (before showing or using their points) or for everyone (the
// hourly sweep). Returns how many points expired. Does nothing while expiry is switched off.
export async function expirePoints(memberId) {
  if (!isPointsExpiryEnabled()) return 0
  const filter = { pointsLeft: { $gt: 0 }, expiresAt: { $lte: new Date() }, ...(memberId && { member: memberId }) }
  let total = 0
  for (const lot of await Transaction.find(filter).select('member shopName pointsLeft expiresAt').sort({ expiresAt: 1 })) {
    try {
      total += await expireLot(lot)
    } catch (err) {
      console.error(`Points expiry for entry ${lot._id}: ${err.message}`)
    }
  }
  return total
}

// After a redemption has taken `points` off the balance: marks them used on the member's credits, soonest expiry
// first, so the points that would lapse first are the ones spent. Returns how many it could place (older
// untracked points may make up the rest).
export async function usePoints(memberId, points) {
  let left = points
  const lots = await Transaction.find({ member: memberId, pointsLeft: { $gt: 0 }, expiresAt: { $gt: new Date() } })
    .select('pointsLeft')
    .sort({ expiresAt: 1, _id: 1 })
  for (const lot of lots) {
    if (left <= 0) break
    // Retry once with the fresh amount if this credit changed in the meantime
    for (let attempt = 0, available = lot.pointsLeft; attempt < 2 && available > 0; attempt++) {
      const take = Math.min(left, available)
      const res = await Transaction.updateOne({ _id: lot._id, pointsLeft: { $gte: take } }, { $inc: { pointsLeft: -take } })
      if (res.modifiedCount === 1) {
        left -= take
        break
      }
      available = (await Transaction.findById(lot._id).select('pointsLeft'))?.pointsLeft ?? 0
    }
  }
  return points - left
}

// Puts points back on credits after a redemption is undone (it failed half-way). Newest-expiring first, the
// reverse of usePoints. If a credit's date passed meanwhile, the next sweep expires what was put back.
export async function unusePoints(memberId, points) {
  let left = points
  const lots = await Transaction.find({ member: memberId, expiresAt: { $exists: true } })
    .select('pointsEarned pointsLeft expiredPoints')
    .sort({ expiresAt: -1, _id: -1 })
  for (const lot of lots) {
    if (left <= 0) break
    const room = (lot.pointsEarned ?? 0) - (lot.pointsLeft ?? 0) - (lot.expiredPoints ?? 0)
    if (room <= 0) continue
    const give = Math.min(left, room)
    await Transaction.updateOne({ _id: lot._id }, { $inc: { pointsLeft: give } })
    left -= give
  }
}

// Gives credits from before expiry existed their dates (credit date + 60 days) and works out how much of each is
// still unused. A member's current balance is spread over their newest credits first — points were always spent
// oldest-first — so what's left sits on the most recent credits. Only touches credits without a date, so it's safe
// on every start.
async function datePastCredits() {
  const memberIds = await Transaction.distinct('member', { pointsEarned: { $gt: 0 }, expiresAt: { $exists: false } })
  for (const memberId of memberIds) {
    try {
      const member = await Member.findById(memberId).select('totalPoints')
      // Points already on dated credits (earned since this was added) are part of the balance too
      const [{ dated = 0 } = {}] = await Transaction.aggregate([
        { $match: { member: memberId, expiresAt: { $exists: true }, pointsLeft: { $gt: 0 } } },
        { $group: { _id: null, dated: { $sum: '$pointsLeft' } } },
      ])
      let unplaced = Math.max(0, (member?.totalPoints ?? 0) - dated)
      const credits = await Transaction.find({ member: memberId, pointsEarned: { $gt: 0 }, expiresAt: { $exists: false } })
        .select('pointsEarned date')
        .sort({ date: -1, _id: -1 })
      for (const credit of credits) {
        const pointsLeft = Math.min(unplaced, credit.pointsEarned)
        unplaced -= pointsLeft
        await Transaction.updateOne(
          { _id: credit._id, expiresAt: { $exists: false } },
          { $set: pointsLotFields(pointsLeft, credit.date) },
        )
      }
      if (unplaced > 0) {
        console.log(`Points expiry: member ${memberId} has ${unplaced} point(s) not from any credit — those don't expire`)
      }
    } catch (err) {
      console.error(`Points expiry: dating past credits of member ${memberId}: ${err.message}`)
    }
  }
  if (memberIds.length) console.log(`Points expiry: dated past credits of ${memberIds.length} member(s)`)
}

// Members are emailed once when some of their points are this many days (or fewer) from expiring
export const REMINDER_DAYS = 7

// Emails every member who has points expiring within REMINDER_DAYS and hasn't been told about them yet: one email
// per member listing how many points lapse on which date. Each credit is reminded about once — claimed before
// sending so two servers can't both send it, and released again if the email fails so the next sweep retries.
// Returns how many members were emailed.
export async function sendExpiryReminders() {
  if (!isPointsExpiryEnabled()) return 0
  const now = new Date()
  const due = {
    pointsLeft: { $gt: 0 },
    expiresAt: { $gt: now, $lte: new Date(now.getTime() + REMINDER_DAYS * DAY_MS) },
    expiryReminderAt: { $exists: false },
  }
  let emailed = 0
  for (const memberId of await Transaction.distinct('member', due)) {
    const claimed = []
    try {
      for (const lot of await Transaction.find({ ...due, member: memberId }).select('pointsLeft expiresAt').sort({ expiresAt: 1 })) {
        const res = await Transaction.updateOne(
          { _id: lot._id, expiryReminderAt: { $exists: false } },
          { $set: { expiryReminderAt: now } },
        )
        if (res.modifiedCount === 1) claimed.push(lot)
      }
      if (!claimed.length) continue
      const member = await Member.findById(memberId).select('name email totalPoints')
      if (!member?.email) continue

      // Points per expiry day, soonest first: [{ date, points }]
      const byDay = []
      for (const lot of claimed) {
        const date = formatDMY(lot.expiresAt)
        const day = byDay.find((d) => d.date === date)
        if (day) day.points += lot.pointsLeft
        else byDay.push({ date, points: lot.pointsLeft })
      }
      const total = byDay.reduce((sum, d) => sum + d.points, 0)
      await sendMail({
        to: member.email,
        subject: `${total} of your ALEOS points expire on ${byDay[0].date} — use them soon`,
        text: reminderEmailText({ member, byDay, total }),
        html: reminderEmailHtml({ member, byDay, total }),
      })
      emailed++
    } catch (err) {
      console.error(`Points expiry reminder for member ${memberId}: ${err.message}`)
      // Let the next sweep try again
      await Transaction.updateMany(
        { _id: { $in: claimed.map((l) => l._id) }, expiryReminderAt: now },
        { $unset: { expiryReminderAt: 1 } },
      ).catch(() => {})
    }
  }
  return emailed
}

function reminderEmailText({ member, byDay, total }) {
  const link = memberLoginLink()
  return [
    `Hi${member.name ? ` ${member.name}` : ''},`,
    `${total} of your ALEOS reward points expire soon:`,
    byDay.map((d) => `• ${d.points} pts on ${d.date}`).join('\n'),
    `Use them at any ALEOS partner shop before then — once expired they can't be restored.`,
    `Your points balance is ${member.totalPoints ?? 0}.${link ? ` See your points at ${link}` : ''}`,
  ].join('\n\n')
}

function reminderEmailHtml({ member, byDay, total }) {
  const link = memberLoginLink()
  const rows = byDay
    .map(
      (d) => `
    <tr>
      <td style="padding:8px 12px;border-top:1px solid #fde68a;font-size:14px">${d.date}</td>
      <td style="padding:8px 12px;border-top:1px solid #fde68a;font-size:14px;text-align:right;font-weight:700">${d.points} pts</td>
    </tr>`,
    )
    .join('')
  return `
<div style="font-family:Arial,Helvetica,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#0f172a">
  <div style="font-size:20px;font-weight:800;color:#1d4ed8;margin-bottom:16px">ALEOS</div>
  <p style="margin:0 0 12px;font-size:15px">Hi${member.name ? ` ${escapeHtml(member.name)}` : ''},</p>
  <p style="margin:0 0 12px;font-size:15px"><strong>${total}</strong> of your reward points expire soon:</p>
  <table style="width:100%;border-collapse:collapse;background:#fffbeb;border:1px solid #fde68a;border-radius:12px">
    <tr>
      <td style="padding:8px 12px;font-size:12px;color:#92400e;font-weight:700">EXPIRES ON</td>
      <td style="padding:8px 12px;font-size:12px;color:#92400e;font-weight:700;text-align:right">POINTS</td>
    </tr>${rows}
  </table>
  <p style="margin:16px 0 0;font-size:15px">Use them at any ALEOS partner shop before then — once expired they can't be restored.</p>
  <p style="margin:12px 0 0;font-size:15px">Your points balance is <strong>${member.totalPoints ?? 0}</strong>.</p>
  ${link ? `<p style="margin:12px 0 0;font-size:13px;color:#64748b"><a href="${escapeHtml(link)}" style="color:#1d4ed8;font-weight:700">Log in</a> to see all your points.</p>` : ''}
</div>`
}

let sweeping = false
async function sweep() {
  if (sweeping) return
  sweeping = true
  try {
    const expired = await expirePoints()
    if (expired) console.log(`Points expiry: ${expired} point(s) expired`)
    const reminded = await sendExpiryReminders()
    if (reminded) console.log(`Points expiry: reminded ${reminded} member(s) about points expiring within ${REMINDER_DAYS} days`)
  } catch (err) {
    console.error(`Points expiry sweep failed: ${err.message}`)
  } finally {
    sweeping = false
  }
}

// Called once when the server starts: dates older credits, then sweeps now and every hour. Runs in the background
// so the server doesn't wait for it.
export function startPointsExpiry() {
  if (!isPointsExpiryEnabled()) {
    console.log('Points expiry: off (set POINTS_EXPIRY_ENABLED=true in .env to turn it on)')
    return
  }
  console.log(`Points expiry: on — points are valid for ${POINTS_VALID_DAYS} days`)
  runPointsExpiryNow()
  setInterval(sweep, SWEEP_EVERY_MS).unref()
}

// Dates older credits, then expires everything past its date. Never throws.
export async function runPointsExpiryNow() {
  try {
    await datePastCredits()
  } catch (err) {
    console.error(`Points expiry: dating past credits failed: ${err.message}`)
  }
  await sweep()
}

// "Next expiry" for a member: the soonest date some of their points lapse, and how many lapse that day (IST).
// null when nothing is due to expire.
export async function nextPointsExpiry(memberId) {
  const lots = await Transaction.find({ member: memberId, pointsLeft: { $gt: 0 }, expiresAt: { $gt: new Date() } })
    .select('pointsLeft expiresAt')
    .sort({ expiresAt: 1 })
    .limit(200)
  if (!lots.length) return null
  const day = (d) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })
  const first = day(lots[0].expiresAt)
  const sameDay = lots.filter((l) => day(l.expiresAt) === first)
  return {
    points: sameDay.reduce((sum, l) => sum + l.pointsLeft, 0),
    date: sameDay[sameDay.length - 1].expiresAt,
  }
}
