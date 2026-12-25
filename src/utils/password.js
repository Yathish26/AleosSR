import bcrypt from 'bcryptjs'
import ApiError from './ApiError.js'

// Optional passwords for merchant and member logins. Only a bcrypt hash is stored, never the password itself.
// Email OTP login keeps working alongside, so accounts made before passwords existed (and anyone who forgot
// theirs) can still get in.

export const PASSWORD_MIN = 8
const PASSWORD_MAX = 72 // bcrypt only looks at the first 72 bytes
const MAX_FAILED_LOGINS = 5
const LOCK_MINUTES = 15

// Throws a 400 with a clear message if the password is too weak. Returns it unchanged otherwise.
export function checkPasswordRules(value) {
  const password = typeof value === 'string' ? value : ''
  if (password.length < PASSWORD_MIN) throw new ApiError(400, `Password must be at least ${PASSWORD_MIN} characters`)
  if (Buffer.byteLength(password) > PASSWORD_MAX) throw new ApiError(400, `Password must be at most ${PASSWORD_MAX} characters`)
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new ApiError(400, 'Password must have at least one letter and one number')
  }
  return password
}

// Mongoose plugin (used by Merchant): the hidden hash, a hasPassword flag the pages can read, and a lock
// after too many wrong passwords in a row.
export function passwordPlugin(schema) {
  schema.add({
    passwordHash: { type: String, select: false },
    hasPassword: { type: Boolean, default: false },
    failedLogins: { type: Number, default: 0, select: false },
    loginLockedUntil: { type: Date, select: false },
  })

  // Never send these to a page, even when they were loaded
  const hide = (doc, ret) => {
    delete ret.passwordHash
    delete ret.failedLogins
    delete ret.loginLockedUntil
    return ret
  }
  schema.set('toJSON', { ...(schema.get('toJSON') || {}), transform: hide })
  schema.set('toObject', { ...(schema.get('toObject') || {}), transform: hide })

  // Checks the rules, then stores the hash (call save() afterwards)
  schema.methods.setPassword = async function setPassword(password) {
    this.passwordHash = await bcrypt.hash(checkPasswordRules(password), 10)
    this.hasPassword = true
    this.failedLogins = 0
    this.loginLockedUntil = undefined
  }

  // The document must be loaded with .select('+passwordHash +failedLogins +loginLockedUntil').
  // Throws 423 while locked, 401 on a wrong password (and counts it); on success clears the count.
  // loginName: what they logged in with, for the error message.
  schema.methods.verifyPassword = async function verifyPassword(password, loginName = 'email') {
    if (this.loginLockedUntil && this.loginLockedUntil > new Date()) {
      const minutes = Math.ceil((this.loginLockedUntil - Date.now()) / 60000)
      throw new ApiError(
        423,
        `Too many wrong passwords. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}, or log in with an OTP.`,
      )
    }
    const ok = typeof password === 'string' && password && (await bcrypt.compare(password, this.passwordHash || ''))
    const Model = this.constructor
    if (!ok) {
      const failedLogins = (this.failedLogins || 0) + 1
      const locked = failedLogins >= MAX_FAILED_LOGINS
      await Model.updateOne(
        { _id: this._id },
        locked
          ? { failedLogins: 0, loginLockedUntil: new Date(Date.now() + LOCK_MINUTES * 60 * 1000) }
          : { failedLogins },
      )
      throw new ApiError(401, `Incorrect ${loginName} or password`)
    }
    if (this.failedLogins || this.loginLockedUntil) {
      await Model.updateOne({ _id: this._id }, { failedLogins: 0, $unset: { loginLockedUntil: 1 } })
    }
  }
}
