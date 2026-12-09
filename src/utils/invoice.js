import fs from 'node:fs'
import PDFDocument from 'pdfkit'

// ALEOS logo shown at the top of the invoice (a copy of the website's public/title.png)
const LOGO_PATH = new URL('../../assets/title.png', import.meta.url)
const logo = fs.existsSync(LOGO_PATH) ? fs.readFileSync(LOGO_PATH) : null

// Tax invoice PDF for a wallet payment (sign-up top-up or recharge).
// Seller details come from .env (all optional): INVOICE_COMPANY_NAME, INVOICE_ADDRESS, INVOICE_GSTIN, INVOICE_EMAIL.
// The built-in PDF fonts have no ₹ sign, so amounts are written as "Rs.".

const seller = () => ({
  name: process.env.INVOICE_COMPANY_NAME?.trim() || 'ALEOS',
  address: process.env.INVOICE_ADDRESS?.trim() || '',
  gstin: process.env.INVOICE_GSTIN?.trim() || '',
  email: process.env.INVOICE_EMAIL?.trim() || process.env.GMAIL_USER?.trim() || '',
})

const money = (n) =>
  `Rs. ${(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const istDate = (d) =>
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
    doc.font('Helvetica').fontSize(9).fillColor('#475569')
    let y = 82
    for (const line of [s.address, s.gstin && `GSTIN: ${s.gstin}`, s.email].filter(Boolean)) {
      doc.text(line, left, y, { width: width / 2 })
      y = doc.y + 2
    }
    doc
      .fontSize(10)
      .fillColor('#0f172a')
      .text(`Invoice No: ${invoiceNumber(payment)}`, left, 82, { width, align: 'right' })
      .text(`Date: ${istDate(payment.createdAt)}`, { width, align: 'right' })
      .text(`Payment Ref: ${payment.reference}`, { width, align: 'right' })

    // Bill to
    y = Math.max(y, doc.y) + 20
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#e2e8f0').stroke()
    y += 12
    doc.font('Helvetica-Bold').fontSize(10).fillColor('#64748b').text('BILL TO', left, y)
    doc.font('Helvetica').fontSize(11).fillColor('#0f172a')
    for (const line of [billTo?.name, billTo?.address, payment.email].filter(Boolean)) doc.text(line)

    // Items table
    y = doc.y + 20
    // Description, Points (70 wide), Rate (80 wide), Amount (92 wide, 8 padding at the right edge)
    const cols = [left, right - 260, right - 180, right - 100]
    doc.rect(left, y, width, 24).fill('#f1f5f9')
    doc.fillColor('#334155').font('Helvetica-Bold').fontSize(10)
    doc.text('Description', cols[0] + 8, y + 8)
    doc.text('Points', cols[1], y + 8, { width: 70, align: 'right' })
    doc.text('Rate', cols[2], y + 8, { width: 80, align: 'right' })
    doc.text('Amount', cols[3], y + 8, { width: 92, align: 'right' })
    y += 32

    const description = 'ALEOS promotional credits'
    doc.fillColor('#0f172a').font('Helvetica').fontSize(10)
    doc.text(description, cols[0] + 8, y, { width: cols[1] - cols[0] - 16 })
    doc.text(payment.points.toLocaleString('en-IN'), cols[1], y, { width: 70, align: 'right' })
    doc.text(money(payment.rechargeAmount / (payment.points || 1)), cols[2], y, { width: 80, align: 'right' })
    doc.text(money(payment.rechargeAmount), cols[3], y, { width: 92, align: 'right' })
    y = doc.y + 14
    doc.moveTo(left, y).lineTo(right, y).strokeColor('#e2e8f0').stroke()

    // Totals
    // 18% GST shown as CGST 9% + SGST 9%; any odd paisa goes to SGST so the two always add up to the GST paid
    const cgst = Math.round(((payment.gst ?? 0) / 2) * 100) / 100
    const sgst = Math.round(((payment.gst ?? 0) - cgst) * 100) / 100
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
