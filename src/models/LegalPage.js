import mongoose from 'mongoose'

// The site's legal pages the admin can edit: Member Terms, Merchant Terms and the Privacy Policy.
// The website shows exactly what's saved here (Aleos/src/components/TermsPage.jsx).
export const LEGAL_PAGE_KEYS = ['member-terms', 'merchant-terms', 'privacy']
export const LEGAL_BODY_MAX = 100000 // characters

// body is plain text the website turns into the page, one block per blank-line-separated chunk:
//   ## Section heading          — starts a numbered section
//   **Label:** text             — a labelled point
//   - item                      — bullet list (one item per line)
//   | a | b | c |               — table (first row is the header)
//   > text                      — small italic note
//   anything else               — a paragraph
const legalPageSchema = new mongoose.Schema(
  {
    key: { type: String, enum: LEGAL_PAGE_KEYS, required: true, unique: true },
    title: { type: String, trim: true, required: true, maxlength: 200 },
    effectiveDate: { type: String, trim: true, maxlength: 100 },
    appliesTo: { type: String, trim: true, maxlength: 500 },
    body: { type: String, required: true, maxlength: LEGAL_BODY_MAX },
    // The admin who saved it last — their login username
    updatedBy: { type: String, trim: true },
  },
  { timestamps: true },
)

export default mongoose.model('LegalPage', legalPageSchema)
