// code: optional machine-readable reason the page can act on, e.g. 'SIGNUP_INCOMPLETE'
export default class ApiError extends Error {
  constructor(statusCode, message, code) {
    super(message)
    this.statusCode = statusCode
    if (code) this.code = code
  }
}
