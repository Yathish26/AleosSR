import LegalPage, { LEGAL_BODY_MAX, LEGAL_PAGE_KEYS } from '../models/LegalPage.js'
import ApiError from '../utils/ApiError.js'

function keyOf(req) {
  const { key } = req.params
  if (!LEGAL_PAGE_KEYS.includes(key)) throw new ApiError(404, 'Unknown page')
  return key
}

// GET /legal/:key (public) — the admin's saved version, or { page: null } if it was never saved
export async function getLegalPage(req, res) {
  const page = await LegalPage.findOne({ key: keyOf(req) }).select('-updatedBy')
  res.json({ success: true, page })
}

// PUT /admin/legal/:key  { title, effectiveDate?, appliesTo?, body }
export async function saveLegalPage(req, res) {
  const key = keyOf(req)
  const text = (v) => String(v ?? '').trim()
  const title = text(req.body.title)
  const effectiveDate = text(req.body.effectiveDate)
  const appliesTo = text(req.body.appliesTo)
  // Keep the body's own spacing; just tidy line endings
  const body = String(req.body.body ?? '').replace(/\r\n?/g, '\n').trim()

  if (!title) throw new ApiError(400, 'Enter a page title')
  if (title.length > 200) throw new ApiError(400, 'Title is too long (200 characters max)')
  if (effectiveDate.length > 100) throw new ApiError(400, 'Effective date is too long')
  if (appliesTo.length > 500) throw new ApiError(400, '“Applies to” is too long (500 characters max)')
  if (!body) throw new ApiError(400, 'The page text cannot be empty')
  if (body.length > LEGAL_BODY_MAX) {
    throw new ApiError(400, `The page text is too long (${LEGAL_BODY_MAX.toLocaleString('en-IN')} characters max)`)
  }

  const page = await LegalPage.findOneAndUpdate(
    { key },
    { $set: { title, effectiveDate, appliesTo, body, updatedBy: req.user.id } },
    { upsert: true, returnDocument: 'after', runValidators: true },
  )
  res.json({ success: true, page })
}
