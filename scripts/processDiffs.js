import fs from 'fs'
import { ordersPath } from './lib/config.js'
import { toCsvRow } from './lib/csv.js'
import { pickerGroups, readVolunteers, volunteerNames } from './lib/data.js'
import { decodeComment, readText } from './lib/util.js'

const orderIds = Object.keys(JSON.parse(fs.readFileSync(ordersPath('orders.json'), 'utf8')))
const names = volunteerNames(readVolunteers())
const combined = readText(ordersPath('combined.txt')).split(',').map(s => s.trim()).filter(Boolean)
const resultsByUser = [toCsvRow(['Order #', 'Picker', 'Comments', 'Missing items'])]
const resultsByItm = {}
const skipped = []
orderIds.forEach(id => {
  const diff = [id]
  const file = ordersPath('gen', `${id}.csv`)
  if (fs.existsSync(file)) {
    const order = fs.readFileSync(file, 'utf8').split(/\r?\n/).map(l => l.split(','))
    const pickers = pickerGroups(order[1][2]).map(g => g.split('-').map(v => `${v} (${names[v] ?? ''})`).join(' & ')).join(' | ')
    if (order.slice(2).every(r => !r[2])) {
      skipped.push(`${order[1][0]} - ${id}`)
      diff.push(pickers, decodeComment(order[1][1]), 'ORDER WAS NOT PICKED')
    } else {
      diff.push(pickers, decodeComment(order[1][1]))
      order.slice(2).forEach(r => {
        const missing = (Number(r[1]) || 0) - (Number(r[2]) || 0)
        if (missing) {
          diff.push(`${missing} ${r[0]} (${r[3]})`)
          resultsByItm[r[0]] = resultsByItm[r[0]] || [r[3]]
          resultsByItm[r[0]].push(`${missing} ${id}`)
        }
      })
    }
  } else if (combined.includes(id)) {
    diff.push('', '', 'Order was combined with another order')
  } else {
    diff.push('', '', 'Order record does not exist')
  }
  resultsByUser.push(toCsvRow(diff))
})
console.log(skipped, skipped.length, ' Orders not filled yet')
fs.writeFileSync(ordersPath('resultsByUser.csv'), resultsByUser.join('\n'))
fs.writeFileSync(ordersPath('resultsByItm.csv'), Object.entries(resultsByItm).map(([name, cells]) => toCsvRow([name, ...cells])).join('\n'))
