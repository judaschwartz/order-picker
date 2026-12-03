import fs from 'fs'
import { execFile } from 'child_process'
import { join } from 'path'
import { ORDER_PREFIX, WWW_DIR, ordersPath } from './config.js'
import { decodeComment, escapeHtml } from './util.js'

const logo = `<img style="width: 290px; height: 70px; margin: 0 30px 0 0;" src="data:image/jpeg;base64,${fs.readFileSync(join(WWW_DIR, 'lzn.jpg')).toString('base64')}">`
const pdfStyle = fs.readFileSync(join(WWW_DIR, 'style-pdf.css'), 'utf8')
const footerTemplate = '<div style="margin: 0 auto 20px; width: 620px;"><p style="font-size: 13px; margin: 3px;"><span class="date"></span> Check the other side of this sheet for more information about your Kemach order<b style="float: right;margin: 0; font-size: 16px;"><span class="pageNumber"></span> of <span class="totalPages"></span></b></p></div>'

export const isValidPrinterName = (name) => /^[\w.@-]*$/.test(String(name ?? ''))

// One shared headless browser instead of launching Chromium for every print
let browserPromise
async function getBrowser () {
  if (!browserPromise) {
    browserPromise = import('puppeteer').then(({ launch }) => launch()).then(browser => {
      browser.on('disconnected', () => { browserPromise = undefined })
      return browser
    }).catch(error => {
      browserPromise = undefined
      throw error
    })
  }
  return browserPromise
}

export async function closeBrowser () {
  if (browserPromise) await (await browserPromise.catch(() => null))?.close()
}

function sendToPrinter (file, printer) {
  const args = printer ? ['-d', printer] : []
  args.push('-o', 'sides=one-sided', '-o', 'fit-to-page', file)
  return new Promise((resolve, reject) => execFile('lp', args, (error, stdout) => error ? reject(error) : resolve(stdout)))
}

function orderSheet ({ id, order, pickerId, pickerName, isCombo, comboOf }) {
  const header = (qtyLabel) => `<tr><th width="90px">${qtyLabel}</th><th width="60px">ID</th><th>Item Name</th></tr>`
  const row = (qty, r) => `<tr><td>${escapeHtml(qty)}</td><td>${escapeHtml(r[3])}</td><td>${escapeHtml(r[0])}</td></tr>`
  const ordered = Number(order[1][3]) || 0
  let body = `<style>${pdfStyle}</style>`
  let received = ordered
  let headerTemplate = `<div style="width: 650px; padding-left: 30px; margin: 8px auto 0; font-size: 20px; display: flex; align-items: center; justify-content: space-between;"><span># ${escapeHtml(ORDER_PREFIX)}-${escapeHtml(id)} for ${escapeHtml(order[1][0])}</span>${logo}</div>`
  if (comboOf) {
    // An original order that was picked as part of a combined order: list what was ordered
    const items = order.slice(2).filter(r => Number(r[1])).map(r => row(r[1], r))
    body += `<h4>This order was picked together with order #${escapeHtml(comboOf)}</h4><table>${header('qty ordered')}${items.join('')}</table>`
    headerTemplate += `<p style="position: fixed; left: 105px; top: 75px; font-size: 16px;">${ordered} items ordered</p>`
  } else {
    const picked = [header('qty picked')]
    const missing = [header('qty missing')]
    order.slice(2).forEach(r => {
      const missed = (Number(r[1]) || 0) - (Number(r[2]) || 0)
      if (Number(r[2])) picked.push(row(r[2], r))
      if (missed) {
        missing.push(row(missed, r))
        received -= missed
      }
    })
    body += `<table>${picked.join('')}</table>`
    if (missing.length > 1) body += `<h4>${ordered - received} Items not received from order:</h4><table>${missing.join('')}</table>`
    headerTemplate += `<p style="position: fixed; left: 105px; top: 75px; font-size: 16px;">${received} items, Picked by ${escapeHtml(pickerName)} (# ${escapeHtml(pickerId)})</p>`
    if (isCombo) headerTemplate += '<p style="font-size: 13px; margin: 3px;">This order was picked as a combo, you must count to confirm all items were received BEFORE splitting the order apart</p>'
  }
  const comment = decodeComment(order[1][1])
  if (comment) body += `<h4>Comments for this order:</h4><p>${escapeHtml(comment).replaceAll('\n', '<br>')}</p>`
  return { body, headerTemplate }
}

export async function printOrderSheet ({ printer = '', ...sheet }) {
  if (!isValidPrinterName(printer)) throw new Error(`invalid printer name "${printer}"`)
  const { body, headerTemplate } = orderSheet(sheet)
  const browser = await getBrowser()
  const page = await browser.newPage()
  const pdfPath = ordersPath('printed', `print-${sheet.id}-${new Date().toTimeString().slice(0, 8).replaceAll(':', '_')}.pdf`)
  try {
    await page.setContent(body)
    await page.pdf({
      path: pdfPath,
      displayHeaderFooter: true,
      headerTemplate,
      footerTemplate,
      format: 'Letter',
      waitForFonts: false,
      printBackground: true,
      margin: { top: '3.1cm', right: '2.5cm', bottom: '1.8cm', left: '2.5cm' }
    })
  } finally {
    await page.close().catch(() => {})
  }
  if (process.env.SKIP_PRINT !== 'true') await sendToPrinter(pdfPath, printer)
  return pdfPath
}
