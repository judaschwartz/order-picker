import { createServer } from 'http'
import fs from 'fs'
import { networkInterfaces } from 'os'
import { join, resolve, sep } from 'path'
import { ORDER_PREFIX, TEST_ORDER_MIN_ID, WWW_DIR, ordersPath } from './lib/config.js'
import { lastPickers, pickerGroups, readRows, readVolunteers, volunteerNames, writeRows } from './lib/data.js'
import { closeBrowser, isValidPrinterName, printOrderSheet } from './lib/print.js'
import {
  alertScript, csvSafe, decodeComment, encodeComment, escapeHtml, isId, jsLiteral,
  normalizeComment, readText, render, timeNow, writeFileAtomic
} from './lib/util.js'

const DEBUG = Boolean(process.env.DEBUG)
const LARGE_ORDER = 83
const SKIP_TO_END_QTY = 998
const ADMIN_ID = '998'
const DUPLICATE_SUBMIT_MS = 2 * 60 * 1000
const MAX_SHOUTOUTS = 100

// ---------------------------------------------------------------------------
// Startup / persisted state
// ---------------------------------------------------------------------------
if (!fs.existsSync(ordersPath('orders.json'))) {
  console.error(`${ordersPath('orders.json')} not found, you need to execute the "npm run init-fresh" command to create the orders`)
  process.exit(1)
}
fs.mkdirSync(ordersPath('printed'), { recursive: true })

const defaults = {
  'blocked.txt': '',
  'combined.txt': '',
  'alerts.json': '{}',
  'pickLine.csv': 'Name,ID,picker,ttl,Start,Aisle',
  'completed-orders.csv': 'name,orderId,picker,qty,start,end,minutes,aisle',
  'volunteers.csv': 'ID,Name,Phone,Email,Age,Own,Start,End,ttl\n998,Admin,,,,,,,0'
}
Object.entries(defaults).forEach(([file, content]) => {
  if (!fs.existsSync(ordersPath(file))) fs.writeFileSync(ordersPath(file), content)
})

const readList = (file) => readText(ordersPath(file)).split(',').map(s => s.trim()).filter(Boolean)
const ordersJson = JSON.parse(readText(ordersPath('orders.json')))
const blocked = readList('blocked.txt')
const combined = readList('combined.txt')
const pickLine = readRows(ordersPath('pickLine.csv'), defaults['pickLine.csv'])
const prodAlerts = JSON.parse(readText(ordersPath('alerts.json'), '{}') || '{}')
const volunteers = readVolunteers()
const recentlyCompleted = new Map()
let shoutouts = []

const saveOrdersJson = () => writeFileAtomic(ordersPath('orders.json'), JSON.stringify(ordersJson, null, 2))
const saveBlocked = () => writeFileAtomic(ordersPath('blocked.txt'), blocked.join(','))
const saveCombined = () => writeFileAtomic(ordersPath('combined.txt'), combined.join(','))
const savePickLine = () => writeFileAtomic(ordersPath('pickLine.csv'), writeRows(pickLine))
const saveAlerts = () => writeFileAtomic(ordersPath('alerts.json'), JSON.stringify(prodAlerts, null, 2))
const saveVolunteers = () => writeFileAtomic(ordersPath('volunteers.csv'), writeRows(volunteers))

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------
const orderFile = (id) => ordersPath('gen', `${id}.csv`)
const orderExists = (id) => isId(id) && fs.existsSync(orderFile(id))

function readOrder (id) {
  try {
    const rows = fs.readFileSync(orderFile(id), 'utf8').split(/\r?\n/).map(l => l.split(',').map(c => c.trim()))
    return rows.length >= 2 ? rows : null
  } catch (error) {
    console.error(`Error reading order file ${id}:`, error.message)
    return null
  }
}

const writeOrder = (id, order) => writeFileAtomic(orderFile(id), order.map(r => r.join(',')).join('\n'))

// Combined orders are stored as consecutive pairs in combined.txt: [id1, id2, id1, id2, ...]
const comboIdOf = (id1, id2) => id1 + id2.padStart(3 * Math.ceil(id2.length / 3), '0')
const comboPairs = () => {
  const pairs = []
  for (let i = 0; i + 1 < combined.length; i += 2) {
    pairs.push({ id1: combined[i], id2: combined[i + 1], comboId: comboIdOf(combined[i], combined[i + 1]) })
  }
  return pairs
}
const pairContaining = (id) => comboPairs().find(p => p.id1 === id || p.id2 === id)
const comboPair = (comboId) => comboPairs().find(p => p.comboId === comboId)
// A combined order is a test order if any of the orders inside it is
function isTestOrder (id) {
  const pair = comboPair(id)
  return pair ? isTestOrder(pair.id1) || isTestOrder(pair.id2) : Number(id) >= TEST_ORDER_MIN_ID
}

const numOrders = () => Object.keys(ordersJson).filter(id => !blocked.includes(id) && !combined.includes(id)).length
const inProgress = () => pickLine.length - 1
const pickLineIndex = (id) => pickLine.findIndex((p, i) => i > 0 && p[1] === id)

function completedRows () {
  return readRows(ordersPath('completed-orders.csv'), defaults['completed-orders.csv'])
}
const completedIds = (rows = completedRows()) => new Set(rows.slice(1).map(r => r[1]).filter(Boolean))

function pickDuration (pick) {
  const end = timeNow()
  const toMinutes = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m }
  let minutes = pick[4] ? toMinutes(end) - toMinutes(pick[4]) : 0
  if (minutes < 0) minutes += 24 * 60
  return [...pick.slice(0, 5), end, minutes, pick[5]]
}

function appendCompleted (row) {
  fs.appendFileSync(ordersPath('completed-orders.csv'), `\n${row.map(c => csvSafe(c)).join(',')}`)
}

const volunteerIndex = (id) => volunteers.findIndex((v, i) => i > 0 && v[0] === String(id))
const volunteerName = (id) => volunteerNames(volunteers)[id]

function alertFor (slot, popup) {
  if (!slot) return ''
  const prefix = popup ? 'POP ' : ''
  return prodAlerts[prefix + slot] || prodAlerts[prefix + slot.replace(/^A/, '')] || ''
}

// ---------------------------------------------------------------------------
// Printing (queued so sheets come out in order and only one PDF renders at a time)
// ---------------------------------------------------------------------------
let printQueue = Promise.resolve()
function queuePrint (sheet) {
  printQueue = printQueue.then(() => printOrderSheet(sheet))
    .then(() => console.log(`Order ${sheet.id} printed successfully`))
    .catch(error => console.error(`Error printing order #${sheet.id}:`, error))
  return printQueue
}

function printOrder (id, order, printer = '') {
  const baseId = id.replace(/-combo$/, '')
  const pair = comboPair(baseId)
  const pickerId = lastPickers(order[1][2])[0] || ADMIN_ID
  if (pair) console.log(`${baseId} is a combo order, also printing original orders`)
  const printOriginals = ({ id1, id2 }) => [id1, id2].forEach(originalId => {
    const inner = comboPair(originalId)
    if (inner) return printOriginals(inner)
    const original = readOrder(`${originalId}-combo`) || readOrder(originalId)
    if (original) queuePrint({ id: originalId, order: original, comboOf: baseId, printer })
  })
  if (pair) printOriginals(pair)
  return queuePrint({ id: baseId, order, pickerId, pickerName: volunteerName(pickerId) || '', isCombo: Boolean(pair), printer })
}

// ---------------------------------------------------------------------------
// Picking flow
// ---------------------------------------------------------------------------
function completeOrder (id, query) {
  if (!isId(id)) return `invalid order # ${escapeHtml(id)}`
  const order = readOrder(id)
  if (!order) return `could not find order #${id} to complete it`
  const lineIndex = pickLineIndex(id)
  const lastCompleted = recentlyCompleted.get(id)
  if (lineIndex === -1 && lastCompleted && Date.now() - lastCompleted < DUPLICATE_SUBMIT_MS) {
    console.warn(`ignoring duplicate submit for order #${id}`)
    return ''
  }
  recentlyCompleted.set(id, Date.now())

  const volNames = []
  let volunteersChanged = false
  ;(lastPickers(order[1][2]).length ? lastPickers(order[1][2]) : [ADMIN_ID]).forEach(pickerId => {
    const vol = volunteers[volunteerIndex(pickerId)]
    if (!vol) return
    if (!vol.slice(9).includes(id)) {
      vol[8] = (Number(vol[8]) || 0) + 1
      vol.push(id)
      volunteersChanged = true
    }
    volNames.push(vol[1])
  })
  if (volunteersChanged) saveVolunteers()
  if (volNames.length) {
    shoutouts.push(volNames.join(' & '))
    shoutouts = shoutouts.slice(-MAX_SHOUTOUTS)
  }

  if (query.comment !== undefined && normalizeComment(query.comment) !== decodeComment(order[1][1])) {
    order[1][1] = encodeComment(query.comment)
    console.info(`comment for order #${id}: ${query.comment}`)
    writeOrder(id, order)
  }
  if (query.print) printOrder(id, order)

  if (lineIndex > -1) {
    const pick = pickLine[lineIndex]
    appendCompleted(pickDuration(pick))
    pickLine.splice(lineIndex, 1)
    savePickLine()
    console.log(`moved #${id} from picking line to completed orders`)
  } else {
    appendCompleted(pickDuration([ordersJson[id] || order[1][0], id, query.picker, '', '', 'offList']))
    console.error(`could not find order #${id} in the picking line`)
  }
  return ''
}

function cancelPick (id) {
  if (!isId(id)) return
  console.info(`canceling picking of order #${id}`)
  const lineIndex = pickLineIndex(id)
  if (lineIndex === -1) return
  pickLine.splice(lineIndex, 1)
  savePickLine()
  const order = readOrder(id)
  if (order) {
    order[1][2] = pickerGroups(order[1][2]).slice(0, -1).join(':')
    writeOrder(id, order)
  }
}

function startPage (query, warn = '') {
  const { user } = query
  if (user && !warn) {
    const pair = isId(user) && pairContaining(user)
    if (pair) warn = `order #${user} was combined with another order, pick order #${pair.comboId} instead`
    else if (blocked.includes(user)) warn = `order #${user} is blocked`
    else warn = `could not find a record for order #${escapeHtml(user)}<br>or order is blocked`
  }
  if (query.lastUser) warn += completeOrder(query.lastUser, query)
  if (query.deleteUser) cancelPick(query.deleteUser)
  return { file: 'start-index.html', values: { WARN: warn } }
}

function startPick (user, order, query) {
  const picker = query.picker
  const pickerLabel = `${volunteerName(picker) ?? 'unregistered volunteer'} (#${picker})`
  console.info(`${pickerLabel} started picking order #${user}`)
  const total = Number(order[1][3]) || 0
  let warn = `THERE ARE A TOTAL OF ${total} ITEMS IN THIS ORDER<br>`
  if (total > LARGE_ORDER) warn += alertScript(`This is a large order (${total} items) use a larger team to pick`)
  const assist = String(query.assist || '').split(',').map(s => s.trim()).filter(isId)
  const group = [picker, ...assist].join('-')
  let lastItm = 1
  if (order[1][2]) {
    order[1][2] += `:${group}`
    const leftOff = order.slice(2).findIndex(r => Number(r[1]) && Number(r[1]) !== Number(r[2]))
    lastItm = leftOff > 1 ? leftOff + 1 : 1
    console.warn(`DUPLICATE: This is pick #${pickerGroups(order[1][2]).length} for order #${user} starting from after item ${order[lastItm][0]}`)
  } else {
    order[1][2] = group
  }
  if (pickLineIndex(user) > -1) {
    console.error(`order #${user} is already in the picking line`)
  } else {
    const aisle = ['1', '2', '3'].includes(query.aisle) ? query.aisle : '3'
    pickLine.push([csvSafe(ordersJson[user] || order[1][0]), user, picker, total, timeNow(), aisle])
    savePickLine()
  }
  return { warn, lastItm }
}

function pickPage (query) {
  const user = query.user
  const order = readOrder(user)
  if (!order) throw new Error(`could not read order #${user}`)
  const lastRow = order.length - 1
  let lastItm = Math.min(Math.max(parseInt(query.itm) || 1, 1), lastRow)
  let warn = ''
  let changed = false

  if (query.picker !== undefined) {
    if (!isId(query.picker)) return startPage({}, `invalid picker ID "${escapeHtml(query.picker)}"`)
    const started = startPick(user, order, query)
    warn += started.warn
    lastItm = started.lastItm
    changed = true
  }

  if (query.comment !== undefined && normalizeComment(query.comment) !== decodeComment(order[1][1])) {
    changed = true
    console.info(`comment for order #${user}: ${query.comment}`)
    order[1][1] = encodeComment(query.comment)
  }

  let qty = null
  if (query.qty !== undefined && lastItm > 1) {
    qty = String(query.qty).trim() === '' ? 0 : Number(query.qty)
    const row = order[lastItm]
    const lastQty = parseInt(row[2]) || 0
    if (!Number.isInteger(qty) || qty < 0) {
      warn += `invalid quantity "${escapeHtml(query.qty)}" was not saved<br>`
      qty = null
    } else if (qty !== SKIP_TO_END_QTY && (qty !== lastQty || row[2] === '' || row[2] === undefined)) {
      changed = true
      DEBUG && console.debug(`picked ${qty} ${row[0]} for order #${user}`)
      if ((parseInt(row[1]) || 0) !== qty && !query.api) {
        console.warn(`DEVIATION: picked ${qty} ${row[0]} for order #${user} but they ordered ${parseInt(row[1]) || 0}`)
      }
      row[2] = String(qty)
    }
  }

  if (changed) {
    writeOrder(user, order)
    DEBUG && console.debug(`order #${user} was updated`)
  }
  if (query.api) return { api: true }

  if (String(order[1][2] || '').includes(':')) {
    warn += 'THIS ORDER HAS BEEN <small>(at least partially) </small>PICKED<br><small>the quantity received box includes the number already picked last time</small><br>'
  }

  let nextItm = order.slice(lastItm + 1).findIndex(r => Number(r[1]) || Number(r[2]))
  if (qty === SKIP_TO_END_QTY) lastItm = lastRow
  const doneRows = order.slice(2, lastItm + 1).map((r, i) => {
    const ordered = Number(r[1]) || 0
    const got = Number(r[2]) || 0
    const klass = ordered !== got ? ' class="discrepancy"' : ''
    return ordered || got ? `<tr${klass} onclick="window.location='/?user=${user}&itm=${i + 1}';"><td>${escapeHtml(r[3])}</td><td>${escapeHtml(r[0])}</td><td>${ordered}</td><td>${got}</td></tr>` : ''
  }).filter(Boolean)
  const doneHeader = '<tr><th width="40px">ID</th><th>Item Name</th><th width="30px">#</th><th width="30px">Got</th></tr>'
  const comment = escapeHtml(decodeComment(order[1][1]))
  const common = { USER: user, ULAST: escapeHtml(order[1][0]), CMT: comment }

  if (nextItm === -1 || lastItm === lastRow) {
    const pickers = lastPickers(order[1][2])
    const pickedBy = `${pickers.map(id => volunteerName(id) || '').join(', ')} (# ${pickers.join(',')})`
    console.info(`Picker ${pickedBy} on confirmation page for order #${user}`)
    if (!doneRows.length) warn += 'This order has no items to pick'
    return {
      file: 'end-index.html',
      values: {
        ...common,
        WARN: warn,
        DONE_LIST: `<table>${doneHeader}${doneRows.join('')}</table>`,
        PICKED_BY: escapeHtml(pickedBy),
        PICKER: pickers[0] || '',
        ASSIST: pickers.slice(1).join(',')
      }
    }
  }

  nextItm += lastItm + 1
  const item = order[nextItm]
  const slot = item[3] || ''
  const popup = alertFor(slot, true)
  if (popup) warn += alertScript(popup)
  const info = alertFor(slot, false)
  const nextRows = order.slice(nextItm + 1).map((r, i) => {
    const needed = (Number(r[1]) || 0) - (Number(r[2]) || 0)
    return Number(r[1]) ? `<tr data-itm="${i + nextItm + 1}" data-n="${escapeHtml(r[1])}"><td>${escapeHtml(r[3])}</td><td>${escapeHtml(r[0])}</td><td>${needed}</td></tr>` : ''
  }).filter(Boolean)
  return {
    file: 'index.html',
    values: {
      ...common,
      WARN: warn,
      SLOT: escapeHtml(slot),
      SIDE: item[4] ? 'side' : '',
      NAME: escapeHtml(item[0]) + (info ? `<i>${escapeHtml(info)}</i>` : ''),
      QTY: escapeHtml(item[1] || '0'),
      FILLED: item[2] !== '0' ? escapeHtml(item[2] || '') : '',
      ITM: nextItm,
      NEXT_LIST: `<table><tr><th width="40px">ID</th><th>Item Name</th><th width="30px">Needed</th></tr>${nextRows.join('')}</table>`,
      DONE_LIST: `<table>${doneHeader}${doneRows.reverse().join('')}</table>`
    }
  }
}

function rootPage (query) {
  const { user } = query
  if (!orderExists(user) || blocked.includes(user)) return startPage(query)
  return pickPage(query)
}

// ---------------------------------------------------------------------------
// Admin
// ---------------------------------------------------------------------------
const html = (markup, sort = '') => ({ html: markup, sort })
const cellText = (cell) => cell && typeof cell === 'object' ? cell.sort : String(cell ?? '')
const cellHtml = (cell) => cell && typeof cell === 'object' ? cell.html : escapeHtml(cell)

function adminTable (headers, rows, title, col = '', id) {
  const descending = col.startsWith('A-')
  const index = headers.indexOf(col.replace(/^A-/, ''))
  if (index > -1) {
    const sortKey = (row) => cellText(row[index])
    const asNumber = (value) => value.trim() === '' ? NaN : Number(value.split(' ')[0].replace(/[:^A]/g, ''))
    rows = [...rows].sort((a, b) => {
      const [aNum, bNum] = [asNumber(sortKey(a)), asNumber(sortKey(b))]
      if (!isNaN(aNum) && !isNaN(bNum)) return aNum - bNum
      return sortKey(a).toLowerCase().localeCompare(sortKey(b).toLowerCase())
    })
    if (descending) rows.reverse()
  }
  const body = [headers, ...rows].map(r => `<tr><td>${r.map(cellHtml).join('</td><td>')}</td></tr>`).join('')
  return `<div class="adminTable" id="${id}"><h2>${escapeHtml(title)}</h2><i>collapse</i><table>${body}</table></div>`
}

const readWww = (file) => fs.readFileSync(join(WWW_DIR, file), 'utf8')

function alertsPage (query) {
  let content = ''
  if (query.remove) {
    delete prodAlerts[query.remove]
    saveAlerts()
    content += `removed alert for ${escapeHtml(query.remove)}`
    console.log('removed alert for', query.remove)
  }
  if (query.prodId && query.itmAlert) {
    prodAlerts[query.prodId.trim().toUpperCase()] = query.itmAlert
    saveAlerts()
    content += `added alert for ${escapeHtml(query.prodId)}`
    console.log('added alert for', query.prodId)
  }
  content += readWww('admin/alerts.html')
  content += adminTable(['delete', 'ID', 'alert'], Object.entries(prodAlerts).map(a => [html('&#10060;'), ...a]), '', query.alerts || '', 'alerts')
  return content
}

function comboTable (query, withSeparate) {
  const rows = comboPairs().map(p => [
    ...(withSeparate ? [html(`<a href="/kadmin?page=block&separate=${p.id1}">&#10060;</a>`)] : []),
    p.id1, p.id2, p.comboId
  ])
  return adminTable([...(withSeparate ? ['Separate'] : []), 'ID1', 'ID2', 'ID'], rows, 'Combined', query.combined || 'ID', 'combined')
}

function blockPage (query) {
  let content = ''
  if (query.block) {
    const pair = pairContaining(query.block)
    if (!ordersJson[query.block]) content += `there is no order # ${escapeHtml(query.block)}`
    else if (pair) content += `order ${query.block} is already combined in ${pair.comboId} and cannot be blocked`
    else if (blocked.includes(query.block)) content += `order ${query.block} is already blocked`
    else {
      blocked.push(query.block)
      saveBlocked()
      content += `added ${query.block} to blocked list`
      console.log('added', query.block, 'to blocked list')
    }
  }
  if (query.unblock && blocked.includes(query.unblock)) {
    blocked.splice(blocked.indexOf(query.unblock), 1)
    saveBlocked()
    content += `removed ${escapeHtml(query.unblock)} from blocked list`
    console.log('removed', query.unblock, 'from blocked list')
  } else if (query.separate) {
    content += separateOrders(query.separate)
  }
  content += readWww('admin/block.html')
  content += adminTable(['Unblock', 'ID'], blocked.map(b => [html(`<a href="/kadmin?page=block&unblock=${escapeHtml(b)}">&#10060;</a>`), b]), 'Blocked', 'ID', 'blocked')
  content += comboTable(query, true)
  return content
}

function combineOrders (id1, id2) {
  if (!isId(id1) || !isId(id2)) return 'order IDs must be numbers'
  if (id1 === id2) return 'you can not combine an order with itself'
  if (blocked.includes(id1) || blocked.includes(id2)) return `one of the orders ${id1} or ${id2} is blocked`
  if (combined.includes(id1) || combined.includes(id2)) return `one of the orders ${id1} or ${id2} is already combined`
  if (pickLineIndex(id1) > -1 || pickLineIndex(id2) > -1) return `one of the orders ${id1} or ${id2} is currently being picked`
  const ord1 = readOrder(id1)
  const ord2 = readOrder(id2)
  if (!ord1 || !ord2) return `could not find order ${ord1 ? id2 : id1} to combine`
  const comboId = comboIdOf(id1, id2)
  if (fs.existsSync(orderFile(comboId)) || ordersJson[comboId]) return `order ${comboId} already exists`
  const items = ord1.slice(2).map((r, i) => {
    const ordered = (Number(r[1]) || 0) + (Number(ord2[i + 2]?.[1]) || 0)
    const picked = (Number(r[2]) || 0) + (Number(ord2[i + 2]?.[2]) || 0)
    return [r[0], ordered || '', picked || '', r[3], r[4] ?? '']
  })
  const total = (Number(ord1[1][3]) || 0) + (Number(ord2[1][3]) || 0)
  const name = csvSafe(`${ord1[1][0]} & ${ord2[1][0]}`)
  const comment = [ord1[1][1], ord2[1][1]].filter(Boolean).join('&#010;')
  writeOrder(comboId, [ord1[0], [name, comment, '', total, ''], ...items])
  ordersJson[comboId] = name
  combined.push(id1, id2)
  saveOrdersJson()
  saveCombined()
  fs.renameSync(orderFile(id1), orderFile(`${id1}-combo`))
  fs.renameSync(orderFile(id2), orderFile(`${id2}-combo`))
  console.log(`combined orders ${id1} and ${id2} new order ID is ${comboId}`)
  return `combined orders ${id1} and ${id2} new order ID is ${comboId}`
}

function separateOrders (id1) {
  const index = combined.indexOf(id1)
  if (index === -1 || index % 2 !== 0) return `order ${escapeHtml(id1)} is not the first order of a combined pair`
  const id2 = combined[index + 1]
  const comboId = comboIdOf(id1, id2)
  if (pickLineIndex(comboId) > -1) return `order ${comboId} is currently being picked and can not be separated`
  combined.splice(index, 2)
  delete ordersJson[comboId]
  saveCombined()
  saveOrdersJson()
  ;[id1, id2].forEach(id => fs.existsSync(orderFile(`${id}-combo`)) && fs.renameSync(orderFile(`${id}-combo`), orderFile(id)))
  if (fs.existsSync(orderFile(comboId))) fs.renameSync(orderFile(comboId), orderFile(`${comboId}-separated`))
  console.log(`Separated ${comboId} back into ${id1} and ${id2}`)
  return `Separated ${comboId} back into ${id1} and ${id2}`
}

function comboPage (query) {
  let content = ''
  if (query.id1 && query.id2) {
    const [a, b] = [query.id1, query.id2].map(id => String(id).replace(/\D/g, '').replace(/^0+(?=\d)/, ''))
    content += escapeHtml(combineOrders(...(Number(a) <= Number(b) ? [a, b] : [b, a])))
  }
  return content + readWww('admin/combo.html') + comboTable(query, false)
}

function countdownPage () {
  const done = completedIds().size
  const picking = inProgress()
  return render(readWww('admin/countdown.html'), {
    DONE: String(done).padStart(3, '0'),
    IN_PROGRESS: String(picking).padStart(2, '0'),
    REMAINING: String(Math.max(numOrders() - done - picking, 0)).padStart(3, '0')
  }) + `<ul>${shoutouts.splice(0).map(s => `<li>${escapeHtml(s)}</li>`).join('')}</ul>`
}

// Totals are computed from the order files so they survive restarts and are always in sync
function itemTotals () {
  const totals = new Map()
  fs.readdirSync(ordersPath('gen')).forEach(file => {
    const match = file.match(/^(\d+)\.csv$/)
    if (!match || isTestOrder(match[1])) return
    const order = readOrder(match[1])
    order?.slice(2).forEach(r => {
      if (!r[0]) return
      const key = `${r[3]}-${r[0]}`
      const t = totals.get(key) || { slot: r[3], name: r[0], ordered: 0, picked: 0 }
      t.ordered += Number(r[1]) || 0
      t.picked += Number(r[2]) || 0
      totals.set(key, t)
    })
  })
  return [...totals.values()].filter(t => t.ordered || t.picked)
}

function itemsPage (query) {
  const rows = itemTotals().map(t => [t.slot, t.name, t.ordered, t.picked, t.ordered - t.picked])
  return adminTable(['id', 'name', 'qtyOrdered', 'qtyPicked', 'qtyLeft'], rows, 'Totals by Item:', query.itms || 'id', 'itms')
}

function ordersPage (query) {
  const completed = completedRows()
  const doneIds = completedIds(completed)
  const total = numOrders()
  let content = adminTable(completed[0], completed.slice(1), `Picked Orders: ${doneIds.size} of ${total}`, query.orders || 'A-end', 'orders')
  content += adminTable(['name', 'orderId', 'picker', 'qty', 'start', 'aisle'], pickLine.slice(1), `In Progress: ${inProgress()}`, query.progress || 'start', 'progress')
  const skip = new Set([...blocked, ...doneIds, ...combined, ...pickLine.slice(1).map(o => o[1])])
  const coming = Object.entries(ordersJson).filter(([id]) => id && !skip.has(id))
  content += adminTable(['orderID', 'name'], coming, `Un-filled Orders: ${coming.length} of ${total}`, query.waiting || 'orderID', 'waiting')
  return content
}

function printPage (query) {
  let content = readWww('admin/print.html')
  const requested = query.printId || query.viewId
  if (!requested) return content
  let orderId = isId(requested) ? requested : ''
  if (orderId && !fs.existsSync(orderFile(orderId))) {
    orderId = fs.existsSync(orderFile(`${orderId}-combo`)) ? `${orderId}-combo` : ''
  }
  const order = orderId && readOrder(orderId)
  if (!order) return content + `could not find order # ${escapeHtml(requested)}`
  if (query.printId) {
    if (!isValidPrinterName(query.printer)) return content + `invalid printer name ${escapeHtml(query.printer)}`
    printOrder(orderId, order, query.printer)
    return content + `attempting to print order # ${orderId}`
  }
  const items = order.slice(2).filter(o => o[1] || o[2]).map((o, i) => [i + 1, ...o])
  return content + adminTable(['seq', ...order[0].slice(0, 4)], items, `#${orderId} ${order[1][0]}, (${order[1][3]} items)`, query.print || '', 'print')
}

function nextVolunteerId () {
  const ids = volunteers.slice(1).map(v => Number(v[0])).filter(id => Number.isInteger(id) && id !== Number(ADMIN_ID))
  let id = Math.max(9, ...ids) + 1
  if (id === Number(ADMIN_ID)) id++
  return id
}

function volunteersPage (query) {
  let content = ''
  if (query.name && csvSafe(query.name)) {
    const id = String(nextVolunteerId())
    const name = csvSafe(query.name, 80)
    console.log('adding volunteer', name, 'with id', id)
    volunteers.push([id, name, csvSafe(query.phone, 20), csvSafe(query.email, 80), csvSafe(query.age, 3), csvSafe(query.hasOrder, 3), timeNow().slice(0, 5), '', '0'])
    saveVolunteers()
    content += `Added volunteer ${escapeHtml(name)} with ID <b id="newVol">${id}</b>`
  } else if (query.volId) {
    const vol = volunteers[volunteerIndex(query.volId)]
    if (!vol) {
      content += `could not find volunteer with ID ${escapeHtml(query.volId)}`
      console.error(`could not find volunteer with ID ${query.volId}`)
    } else {
      console.log('checking out volunteer', query.volId)
      content += `Checked out volunteer with ID ${escapeHtml(query.volId)}`
      vol[7] = timeNow().slice(0, 5)
      saveVolunteers()
    }
  }
  content += readWww('admin/volunteers.html')
  if (query.page.startsWith('volunteers')) {
    const people = volunteers.slice(1).filter(v => v[0] !== ADMIN_ID)
    const active = people.filter(v => !v[7]).map(v => [...v.slice(0, 7), html(`<button onclick="checkout('${escapeHtml(v[0])}')">Checkout</button>`), v[8]])
    const inactive = people.filter(v => v[7]).map(v => {
      const toMinutes = (t) => { const [h, m] = String(t || '').split(':').map(Number); return h * 60 + m }
      let minutes = toMinutes(v[7]) - toMinutes(v[6])
      if (minutes < 0) minutes += 24 * 60
      const duration = isNaN(minutes) ? '' : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`
      return [...v.slice(0, 9), duration]
    })
    content += adminTable(volunteers[0], active, `${active.length} Active Volunteers`, query.active || 'A-ID', 'active')
    content += adminTable([...volunteers[0], 'Time'], inactive, `${inactive.length} Finished Volunteers`, query.done || 'A-ID', 'done')
  }
  return content
}

const adminPages = [
  ['alert', alertsPage],
  ['block', blockPage],
  ['combo', comboPage],
  ['item', itemsPage],
  ['order', ordersPage],
  ['print', printPage],
  ['volunteer', volunteersPage]
]

function adminPage (query) {
  const page = query.page || ''
  if (page.startsWith('count')) return countdownPage()
  let content = readWww('admin/index.html')
  try {
    const handler = adminPages.find(([prefix]) => page.startsWith(prefix))?.[1]
    content += handler ? handler({ ...query, page }) : readWww('admin/menu.html')
  } catch (error) {
    console.error('error rendering admin page', page, error)
    content += `THERE WAS AN ERROR RENDERING ADMIN PAGE ${escapeHtml(page)}<br>` + escapeHtml(error.stack).replaceAll('\n', '<br>')
  }
  return content
}

function startScript () {
  return render(readWww('start-index.js'), {
    ORDERS: jsLiteral(ordersJson),
    VOLUNTEERS: jsLiteral(volunteerNames(volunteers)),
    PREFIX: jsLiteral(ORDER_PREFIX),
    BLOCKED: jsLiteral(blocked.map(Number))
  })
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const CONTENT_TYPES = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  svg: 'image/svg+xml',
  ico: 'image/x-icon'
}

function send (res, status, body, type = 'html', headers = {}) {
  res.writeHead(status, { 'Content-Type': CONTENT_TYPES[type] || 'application/octet-stream', 'Cache-Control': 'no-store', ...headers })
  res.end(res.req.method === 'HEAD' ? undefined : body)
}

function serveStatic (req, res, pathname) {
  let file
  try {
    file = resolve(WWW_DIR, '.' + decodeURIComponent(pathname))
  } catch {
    return send(res, 400, '<h1>400 Bad Request</h1>')
  }
  if (!file.startsWith(WWW_DIR + sep) || file.includes('\0')) return send(res, 404, '<h1>404 Not Found</h1>')
  fs.stat(file, (statError, stats) => {
    if (statError || !stats.isFile()) return send(res, 404, '<h1>404 Not Found</h1>')
    const ext = file.split('.').at(-1).toLowerCase()
    const etag = `"${stats.size}-${stats.mtimeMs}"`
    // Revalidate on every load so tablets pick up code changes, but skip the download when unchanged
    const headers = { 'Cache-Control': ext === 'html' ? 'no-store' : 'no-cache', ETag: etag }
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers)
      return res.end()
    }
    fs.readFile(file, (readError, content) => {
      if (readError) return send(res, 500, `Internal Server Error: ${readError.code}`)
      send(res, 200, content, ext, headers)
    })
  })
}

function handle (req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '<h1>405 Method Not Allowed</h1>', 'html', { Allow: 'GET, HEAD' })
  let url
  try {
    url = new URL(req.url, 'http://localhost')
  } catch {
    return send(res, 400, '<h1>400 Bad Request</h1>')
  }
  const query = Object.fromEntries(url.searchParams)
  const { pathname } = url
  try {
    if (pathname === '/') {
      const result = rootPage(query)
      if (result.api) return send(res, 200, 'ok', 'txt')
      return send(res, 200, render(readWww(result.file), result.values))
    }
    if (pathname === '/kadmin') return send(res, 200, adminPage(query))
    if (pathname === '/start-index.js') return send(res, 200, startScript(), 'js')
    if (pathname === '/api.html') return send(res, 200, query.api === 'orders' ? JSON.stringify(ordersJson, null, 2) : '', query.api === 'orders' ? 'json' : 'html')
  } catch (error) {
    console.error(`error handling ${req.url}`, error)
    return send(res, 500, render(readWww('error.html'), { WARN: escapeHtml(error.stack).replaceAll('\n', '<br>') }))
  }
  serveStatic(req, res, pathname)
}

function lanAddresses () {
  const addresses = Object.values(networkInterfaces()).flat()
    .filter(({ family, internal }) => (family === 'IPv4' || family === 4) && !internal)
    .map(({ address }) => address)
  return addresses.sort((a, b) => Number(b.startsWith('192.168.')) - Number(a.startsWith('192.168.')))
}

const PORT = Number(process.env.PORT) || 3000
const HOST = process.env.LOCAL_IP || process.env.HOST || '0.0.0.0'
const server = createServer(handle)

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE' ? `Port ${PORT} is already in use, is the server already running?` : error)
  process.exit(1)
})

server.listen(PORT, HOST, () => {
  DEBUG && console.debug('Debugging is enabled')
  const hosts = HOST === '0.0.0.0' ? lanAddresses() : [HOST]
  console.log(`Server is running for ${ORDER_PREFIX}. There are ${numOrders()} orders to pick`)
  console.log('Any device on this wifi network can access the application in their browser at:')
  hosts.forEach(h => console.log(`  http://${h}:${PORT}/`))
  if (!hosts.length) console.log(`  (no network found yet) http://localhost:${PORT}/`)
})

// Keep the server running through an unexpected error instead of taking down every tablet
process.on('uncaughtException', (error) => console.error('UNCAUGHT ERROR', error))
process.on('unhandledRejection', (error) => console.error('UNHANDLED PROMISE REJECTION', error))

const shutdown = async () => {
  server.close()
  await closeBrowser().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
