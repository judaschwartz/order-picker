import fs from 'fs-extra'
import { ORDER_PREFIX, TEST_ORDER_MIN_ID, ordersPath } from './lib/config.js'
import { parseCsv } from './lib/csv.js'
import { csvSafe } from './lib/util.js'

const fail = (message) => {
  console.error(message)
  process.exit(1)
}
const path = ordersPath()
if (!fs.existsSync(ordersPath('allOrders.csv')) || !fs.existsSync(ordersPath('nameSlot.csv'))) {
  fail(`Missing allOrders.csv or nameSlot.csv in ${path} please add and try again`)
}
const withProduce = process.env.PRODUCE ? process.env.PRODUCE === 'true' : ORDER_PREFIX[0] === 'P'
const PRODUCE_QTYS = ['4', '2', '4', '3', '1'] // apple, carrot, onion, orange, potato

const readCsv = (file) => {
  try {
    return parseCsv(fs.readFileSync(ordersPath(file), 'utf8'), { strict: true })
  } catch (error) {
    fail(`Could not read ${file}: ${error.message}`)
  }
}
const isBlank = (row) => row.every(c => !c.trim())
// nameSlot.csv columns: pick seq, slot, name, expected total qty (optional)
const names = readCsv('nameSlot.csv').slice(1).filter(r => !isBlank(r)).map(r => r.map(c => c.trim()))
const orderRows = readCsv('allOrders.csv').filter(r => !isBlank(r)).map(r => r.map(c => c.trim()))
// allOrders.csv columns: name, spouse, phone, ...items, [produce Y/N on pesach], order ID
const itemColumns = (row) => row.slice(3, withProduce ? -2 : -1)
const hasItems = (row) => itemColumns(row).some(q => parseInt(q) > 0)

const orders = orderRows.filter(row => /^\d+$/.test(row.at(-1)))
const expectedItems = names.length - (withProduce ? PRODUCE_QTYS.length : 0)
const badRow = orders.find(row => itemColumns(row).length > expectedItems)
if (badRow) {
  fail(`Order ${badRow.at(-1)} has ${itemColumns(badRow).length} item columns but nameSlot.csv has ${expectedItems} items` +
    (withProduce ? ' (plus 5 produce rows)' : '') + '. Check that the files match (set PRODUCE=true/false if needed)')
}
const shortRow = orders.find(row => itemColumns(row).length !== expectedItems)
if (shortRow) {
  console.warn(`WARNING: order ${shortRow.at(-1)} has ${itemColumns(shortRow).length} item columns but nameSlot.csv has ${expectedItems} items` +
    (withProduce ? ' (plus 5 produce rows)' : '') + ', item names may not line up with the order form')
}
if (orderRows.length > orders.length + 1) {
  console.warn(`WARNING: skipped ${orderRows.length - orders.length - 1} rows without a numeric order ID (last column)`)
}

if (process.env.WIPE) {
  const oldPath = ordersPath('old', new Date().toISOString().replace(/[:.]/g, '-'))
  fs.mkdirSync(oldPath, { recursive: true })
  fs.readdirSync(path).forEach(i => i !== 'old' && fs.moveSync(ordersPath(i), `${oldPath}/${i}`))
  fs.copyFileSync(`${oldPath}/allOrders.csv`, ordersPath('allOrders.csv'))
  fs.copyFileSync(`${oldPath}/nameSlot.csv`, ordersPath('nameSlot.csv'))
  fs.writeFileSync(ordersPath('completed-orders.csv'), 'name,orderId,picker,qty,start,end,minutes,aisle')
  fs.writeFileSync(ordersPath('volunteers.csv'), 'ID,Name,Phone,Email,Age,Own,Start,End,ttl\n998,Admin,,,,,,,0')
  fs.writeFileSync(ordersPath('pickLine.csv'), 'Name,ID,picker,ttl,Start,Aisle')
  fs.writeFileSync(ordersPath('alerts.json'), JSON.stringify({}))
  fs.writeFileSync(ordersPath('blocked.txt'), '')
  fs.writeFileSync(ordersPath('combined.txt'), '')
}
if (!fs.existsSync(ordersPath('old'))) fail('You must run init-fresh on first attempt')

fs.existsSync(ordersPath('gen')) && fs.moveSync(ordersPath('gen'), ordersPath('old', 'gen'), { overwrite: true })
fs.mkdirSync(ordersPath('gen'), { recursive: true })

const jsonFile = {}
const itmTotals = {}
let created = 0
orders.filter(hasItems).forEach(l => {
  const id = String(parseInt(l.at(-1)))
  if (jsonFile[id]) console.warn(`WARNING: order ID ${id} appears more than once in allOrders.csv, only the last one is used`)
  const name = csvSafe([l[0], l[1], l[2]].join(' ').toUpperCase(), 300).replace(/ +/g, ' ')
  jsonFile[id] = name
  let ttl = 0
  const itms = itemColumns(l)
  if (withProduce) itms.push(...(l.at(-2).toUpperCase() === 'Y' ? PRODUCE_QTYS : [0, 0, 0, 0, 0]))

  const order = itms.map((n, i) => {
    const qty = parseInt(n) > 0 ? parseInt(n) : ''
    const [seq, slot, itemName] = names[i] || [String(i + 1000), `UNKNOWN${i}`, `unknown item ${i + 1}`]
    if (qty) {
      const key = `A${slot}-${itemName}`
      if (Number(id) < TEST_ORDER_MIN_ID) itmTotals[key] = (itmTotals[key] || 0) + qty // don't count test order items
      ttl += qty
    }
    return [seq, csvSafe(itemName), qty, '', 'A' + slot]
  }).sort((a, b) => parseInt(a[0]) - parseInt(b[0])).map(r => r.slice(1).join(','))
  fs.writeFileSync(ordersPath('gen', `${id}.csv`), ['name,ordered,picked,slot,ss', `${name},,,${ttl},`, ...order].join('\n'))
  created++
})
fs.writeFileSync(ordersPath('orders.json'), JSON.stringify(jsonFile, null, 2))
console.log('QTY Sanity Check')
names.forEach((n) => {
  const key = `A${n[1]}-${n[2]}`
  const ttl = itmTotals[key]
  if (ttl && n[3] && Number(n[3]) !== ttl) console.log('totals for', n[2], 'are NOT the same', n[3], ttl)
  else if (n[3] && ttl) console.log('totals for', n[2], 'are the same', n[3])
  else console.log('no totals for', key)
})
fs.writeFileSync(ordersPath('itmTotals.json'), JSON.stringify(itmTotals, null, 2))
console.log(`${created} Orders Created`)
if (process.env.WIPE) console.log(`WIPE MODE ENABLED - ALL DATA IN ORDERS ${ORDER_PREFIX} FOLDER WAS MOVED TO ${ordersPath('old')}`)
