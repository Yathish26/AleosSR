import fs from 'node:fs'
import PDFDocument from 'pdfkit'

// ALEOS logo shown at the top of the invoice (a copy of the website's public/title.png)
const LOGO_PATH = new URL('../../assets/title.png', import.meta.url)
const logo = fs.existsSync(LOGO_PATH) ? fs.readFileSync(LOGO_PATH) : null
// Also shown at the top of the invoice email (attached inline)
export const invoiceLogo = logo

// Tax invoice PDF for a wallet payment (sign-up top-up or recharge).
// The seller ("From") is the business behind ALEOS: name and address as on its Udyam registration certificate.
// .env can override any of it: INVOICE_COMPANY_NAME, INVOICE_ADDRESS (lines separated by "|"), INVOICE_GSTIN,
// INVOICE_EMAIL.
// The built-in PDF fonts have no ₹ sign, so amounts are written as "Rs.".

const SELLER = {
  name: 'RIDDHI SREE AGENCIES',
  // Official address of the enterprise, as on its Udyam registration certificate
  address: [
    '#5-168B16, SES Master, 1st Floor',
    'Marpady Village, Moodabidri',
    'Dakshina Kannada, Karnataka - 574227',
  ],
  gstin: '29CZFPB6288M2ZO', // from the GST registration certificate
  email: 'aleosofficials@gmail.com',
}

// Service Accounting Code for the promotional credits line on the invoice
const SAC_CODE = '996211'

// The "From" details, also used by the invoice email
export const invoiceSeller = () => seller()

// 18% GST as CGST 9% + SGST 9%; any odd paisa goes to SGST so the two always add up to the GST paid
export function splitGst(gst = 0) {
  const cgst = Math.round((gst / 2) * 100) / 100
  return { cgst, sgst: Math.round((gst - cgst) * 100) / 100 }
}

const seller = () => ({
  name: process.env.INVOICE_COMPANY_NAME?.trim() || SELLER.name,
  address: process.env.INVOICE_ADDRESS?.trim()
    ? process.env.INVOICE_ADDRESS.split('|').map((l) => l.trim()).filter(Boolean)
    : SELLER.address,
  gstin: process.env.INVOICE_GSTIN?.trim() || SELLER.gstin,
  email: process.env.INVOICE_EMAIL?.trim() || SELLER.email,
})

const money = (n) =>
  `Rs. ${(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export const istDate = (d) =>
  new Date(d).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })

// e.g. ALE-20261209-3F9A1C — the payment's date (IST) plus the end of its id, so it never changes for a payment
export function invoiceNumber(payment) {
  const created = new Date(new Date(payment.createdAt).getTime() + 5.5 * 60 * 60 * 1000)
  const ymd = created.toISOString().slice(0, 10).replace(/-/g, '')
  return `ALE-${ymd}-${String(payment._id).slice(-6).toUpperCase()}`
}

// -> Promise<Buffer>
export function buildInvoicePdf(payment, { billTo } = {}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 })
    const chunks = []
    doc.on('data', (c) => chunks.push(c))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    const s = seller()
    const left = 50
    const right = doc.page.width - 50
    const width = right - left

    // Header
    // The logo image is about 3:1 with white space around the letters; 150 wide = 50 tall
    if (logo) doc.image(logo, left - 4, 34, { width: 150 })
    else doc.fillColor('#1d4ed8').font('Helvetica-Bold').fontSize(24).text(s.name, left, 50)
    doc.fillColor('#0f172a').font('Helvetica-Bold').fontSize(16).text('TAX INVOICE', left, 50, { width, align: 'right' })
    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Invoice No: ${invoiceNumber(payment)}`, left, 82, { width, align: 'right' })
      .text(`Date: ${istDate(payment.createdAt)}`, { width, align: 'right' })
      .text(`Payment Ref: ${payment.reference}`, { width, align: 'right' })

    // From (seller) on the left, Bill To (merchant) on the right
    let y = Math.max(doc.y, 96) + 16
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#e2e8f0').stroke()
    y += 12
    const half = width / 2 - 10
    const billX = left + width / 2 + 10

    doc.font('Helvetica-Bold').fontSize(10).fillColor('#64748b').text('FROM', left, y)
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a').text(s.name, left, doc.y + 2, { width: half })
    doc.font('Helvetica').fontSize(9.5).fillColor('#334155')
    for (const line of s.address) doc.text(line, { width: half })
    if (s.gstin) doc.text(`GSTIN: ${s.gstin}`, { width: half })
    if (s.email) doc.text(`Email: ${s.email}`, { width: half })
    const fromBottom = doc.y

    doc.font('Helvetica-Bold').fontSize(10).fillColor('#64748b').text('BILL TO', billX, y)
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#0f172a')
    if (billTo?.name) doc.text(billTo.name, billX, doc.y + 2, { width: half })
    doc.font('Helvetica').fontSize(9.5).fillColor('#334155')
    if (billTo?.address) doc.text(billTo.address, billX, doc.y, { width: half })
    doc.text(`Email: ${payment.email}`, billX, doc.y, { width: half })

    // Items table
    y = Math.max(fromBottom, doc.y) + 20
    // Description, SAC (70 wide), Points (70 wide), Rate (80 wide), Amount (92 wide, 8 padding at the right edge)
    const cols = [left, right - 330, right - 260, right - 180, right - 100]
    doc.rect(left, y, width, 24).fill('#f1f5f9')
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(10)
    doc.text('Description', cols[0] + 8, y + 8)
    doc.text('SAC', cols[1], y + 8, { width: 70, align: 'center' })
    doc.text('Points', cols[2], y + 8, { width: 70, align: 'right' })
    doc.text('Rate', cols[3], y + 8, { width: 80, align: 'right' })
    doc.text('Amount', cols[4], y + 8, { width: 92, align: 'right' })
    y += 32

    const description = 'ALEOS promotional credits'
    doc.fillColor('#0f172a').font('Helvetica').fontSize(10)
    doc.text(description, cols[0] + 8, y, { width: cols[1] - cols[0] - 16 })
    doc.text(SAC_CODE, cols[1], y, { width: 70, align: 'center' })
    doc.text(payment.points.toLocaleString('en-IN'), cols[2], y, { width: 70, align: 'right' })
    doc.text(money(payment.rechargeAmount / (payment.points || 1)), cols[3], y, { width: 80, align: 'right' })
    doc.text(money(payment.rechargeAmount), cols[4], y, { width: 92, align: 'right' })
    y = doc.y + 14
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#e2e8f0').stroke()

    // Totals
    const { cgst, sgst } = splitGst(payment.gst ?? 0)
    const rows = [
      ['Taxable value', payment.rechargeAmount],
      ['CGST @ 9%', cgst],
      ['SGST @ 9%', sgst],
      payment.convenienceFee ? ['Convenience fee', payment.convenienceFee] : null,
      payment.onboardingFee ? ['Onboarding fee', payment.onboardingFee] : null,
      payment.onboardingTax ? ['GST on onboarding fee', payment.onboardingTax] : null,
    ].filter(Boolean)
    y += 10
    for (const [label, value] of rows) {
      doc.font('Helvetica').fontSize(10).fillColor('#334155')
      doc.text(label, right - 260, y, { width: 160, align: 'right' })
      doc.text(money(value), right - 100, y, { width: 100, align: 'right' })
      y += 18
    }
    doc.rect(right - 260, y, 260, 28).fill('#061e52') // the logo's navy
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(12)
    doc.text('Total paid', right - 252, y + 8, { width: 150, align: 'right' })
    doc.text(money(payment.amount), right - 100, y + 8, { width: 92, align: 'right' })

    // Footer
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#64748b')
      .text(
        `${payment.points.toLocaleString('en-IN')} promotional credit points (1 point per Rs. 1 of taxable value). ` +
          'This is a computer-generated invoice and needs no signature.',
        left,
        y + 60,
        { width },
      )

    doc.end()
  })
}
