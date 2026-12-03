import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../scripts/lib/config.js'
import { parseCsv } from '../scripts/lib/csv.js'

const PREFIX = `TEST_${process.pid}`
const DIR = join(ROOT, 'orders', PREFIX)
const PORT = 3900 + (process.pid % 90)
const BASE = `http://127.0.0.1:${PORT}`
const env = { ...process.env, ORDER_PREFIX: PREFIX, PRODUCE: 'true', PORT: String(PORT), HOST: '127.0.0.1', SKIP_PRINT: 'true' }
let server
let log = ''

const get = async (path) => {
  const res = await fetch(BASE + path, { redirect: 'manual' })
  return { status: res.status, text: await res.text(), headers: res.headers }
}
const readOrder = (id) => fs.readFileSync(join(DIR, 'gen', `${id}.csv`), 'utf8').split('\n').map(l => l.split(','))

function startServer () {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, ['scripts/server.js'], { cwd: ROOT, env })
    server.stdout.on('data', d => { log += d; if (String(d).includes('Server is running')) resolve() })
    server.stderr.on('data', d => { log += d })
    server.on('exit', code => reject(new Error(`server exited ${code}\n${log}`)))
  })
}
async function restartServer () {
  server.removeAllListeners('exit')
  const exited = new Promise(resolve => server.once('exit', resolve))
  server.kill()
  await exited
  await startServer()
}

before(async () => {
  fs.mkdirSync(DIR, { recursive: true })
  for (const f of ['allOrders.csv', 'nameSlot.csv']) fs.copyFileSync(join(ROOT, 'orders/EXAMPLE', f), join(DIR, f))
  // a customer name with a comma, quotes and backslash (quoted in the CSV the way Excel exports it)
  fs.appendFileSync(join(DIR, 'allOrders.csv'), '\r\n"O\'Brien, ""Q"" \\ `x`",,,1,,,,,,,,,,,,,,,N,103\r\n')
  execFileSync(process.execPath, ['scripts/makeOrders.js'], { cwd: ROOT, env: { ...env, WIPE: 'true' } })
  await startServer()
})

after(() => {
  server?.removeAllListeners('exit')
  server?.kill()
  fs.rmSync(DIR, { recursive: true, force: true })
})

test('makeOrders parses quoted CSV fields and keeps order files comma safe', () => {
  const orders = JSON.parse(fs.readFileSync(join(DIR, 'orders.json'), 'utf8'))
  assert.equal(orders['103'], 'O\'BRIEN "Q" \\ `X`')
  assert.equal(readOrder(103)[1].length, 5)
  assert.equal(readOrder(101).length, 22)
})

test('start page script embeds orders with special characters as valid JS', async () => {
  const { text, headers } = await get('/start-index.js')
  assert.match(headers.get('content-type'), /javascript/)
  const orders = new Function('location', 'window', `${text.split('function validateForm')[0]}; return orders`)({ href: 'http://x/' }, { history: { replaceState () {} } })
  assert.equal(orders['103'], 'O\'BRIEN "Q" \\ `X`')
})

test('static files are served safely', async () => {
  assert.equal((await get('/style1.css')).status, 200)
  const img = await fetch(`${BASE}/lzn.jpg`).then(r => r.arrayBuffer())
  assert.deepEqual(Buffer.from(img), fs.readFileSync(join(ROOT, 'www/lzn.jpg')))
  for (const p of ['/../orders/EXAMPLE/allOrders.csv', '/%2e%2e/package.json', '/..%2fpackage.json']) {
    assert.equal((await get(p)).status, 404, p)
  }
  const post = await fetch(BASE + '/', { method: 'POST' })
  assert.equal(post.status, 405)
})

test('invalid order ids never touch files outside gen', async () => {
  const { status, text } = await get('/?user=../volunteers&picker=998')
  assert.equal(status, 200)
  assert.match(text, /Start an Order/)
  assert.match(fs.readFileSync(join(DIR, 'volunteers.csv'), 'utf8'), /^ID,Name/)
})

test('full pick flow with a completed order', async () => {
  let page = await get('/?user=101&picker=998&assist=&aisle=2')
  assert.match(page.text, /THERE ARE A TOTAL OF/)
  assert.equal(readOrder(101)[1][2], '998')
  assert.match(fs.readFileSync(join(DIR, 'pickLine.csv'), 'utf8'), /,101,998,/)
  const itm = page.text.match(/name="itm" hidden value="(\d+)"/)[1]
  page = await get(`/?user=101&itm=${itm}&qty=1&comment=${encodeURIComponent('needs, help\r\n</textarea><b>x</b>')}`)
  assert.equal(readOrder(101)[Number(itm)][2], '1')
  assert.equal(readOrder(101)[1][1], 'needs&#44; help&#010;</textarea><b>x</b>')
  assert.match(page.text, /needs, help\n&lt;\/textarea&gt;&lt;b&gt;x&lt;\/b&gt;<\/textarea>/)
  page = await get('/?user=101&itm=3&qty=abc')
  assert.match(page.text, /invalid quantity/)
  page = await get('/?user=101&itm=999999&qty=998')
  assert.match(page.text, /Finished order #101/)
  assert.match(page.text, /name="picker" value="998"/)
  await get('/?lastUser=101&picker=998&assist=')
  await get('/?lastUser=101&picker=998&assist=')
  const completed = fs.readFileSync(join(DIR, 'completed-orders.csv'), 'utf8').trim().split('\n')
  assert.equal(completed.filter(l => l.split(',')[1] === '101').length, 1, 'duplicate submit is ignored')
  assert.doesNotMatch(fs.readFileSync(join(DIR, 'pickLine.csv'), 'utf8'), /,101,/)
  const count = await get('/kadmin?page=count')
  assert.match(count.text, /<b>001<\/b> Orders Completed/)
  assert.match(count.text, /<li>Admin<\/li>/)
})

test('pick line matches order ids exactly', async () => {
  await get('/?user=105&picker=998')
  await get('/?user=10&picker=998') // not a real order
  await get('/?user=102&picker=998')
  const ids = fs.readFileSync(join(DIR, 'pickLine.csv'), 'utf8').split('\n').slice(1).map(l => l.split(',')[1])
  assert.deepEqual(ids.sort(), ['102', '105'])
  await get('/?deleteUser=102&picker=998')
  assert.equal(readOrder(102)[1][2], '')
})

test('volunteer names with quotes survive a restart', async () => {
  const page = await get(`/kadmin?page=volunteers&name=${encodeURIComponent('Jo "J", <b>Smith</b>')}&phone=1,2&email=a@b.c`)
  assert.match(page.text, /ID <b id="newVol">10<\/b>/)
  assert.doesNotMatch(page.text, /<b>Smith<\/b>/)
  await restartServer()
  const script = (await get('/start-index.js')).text
  assert.match(script, /"10":"Jo \\"J\\" <b>Smith<\/b>"|"10":"Jo \\"J\\" \\u003cb>Smith\\u003c\/b>"/)
  const count = await get('/kadmin?page=count')
  assert.match(count.text, /<b>001<\/b> Orders Completed/, 'completed count survives restart')
})

test('combine, block and separate orders', async () => {
  const totalsBefore = (await get('/kadmin?page=items')).text.match(/<table>.*<\/table>/s)[0]
  let page = await get('/kadmin?page=combo&id1=106&id2=106')
  assert.match(page.text, /can not combine an order with itself/)
  page = await get('/kadmin?page=combo&id1=107&id2=106')
  assert.match(page.text, /new order ID is 106107/)
  assert.ok(fs.existsSync(join(DIR, 'gen/106-combo.csv')))
  const totalsCombined = (await get('/kadmin?page=items')).text.match(/<table>.*<\/table>/s)[0]
  assert.equal(totalsCombined, totalsBefore, 'combined orders still count in item totals')
  page = await get('/?user=106&picker=998')
  assert.match(page.text, /pick order #106107 instead/)
  page = await get('/kadmin?page=block&block=107')
  assert.match(page.text, /already combined in 106107/)
  page = await get('/kadmin?page=block&separate=107')
  assert.match(page.text, /not the first order of a combined pair/)
  page = await get('/kadmin?page=block&separate=106')
  assert.match(page.text, /Separated 106107/)
  assert.ok(fs.existsSync(join(DIR, 'gen/106.csv')))
  page = await get('/kadmin?page=block&block=12345')
  assert.match(page.text, /there is no order/)
})

test('popup alerts with quotes do not break the page and match slots with or without the A prefix', async () => {
  await get(`/kadmin?page=alerts&prodId=${encodeURIComponent('POP 3')}&itmAlert=${encodeURIComponent("Don't use the SIDE slot </script>")}`)
  const page = await get('/?user=105&itm=1')
  assert.match(page.text, /alert\("Don't use the SIDE slot \\u003c\/script>"\)/)
})

test('printer names are validated', async () => {
  const page = await get(`/kadmin?page=print&printId=101&printer=${encodeURIComponent('x;touch /tmp/pwned')}`)
  assert.match(page.text, /invalid printer name/)
})

test('admin pages render', async () => {
  for (const p of ['', 'volunteers', 'alerts', 'combo', 'print', 'orders', 'items', 'block']) {
    const { status, text } = await get(`/kadmin?page=${p}`)
    assert.equal(status, 200)
    assert.doesNotMatch(text, /ERROR RENDERING/, p)
  }
  const items = (await get('/kadmin?page=items')).text
  assert.match(items, /<tr><td>A3<\/td><td>cups<\/td><td>\d+<\/td><td>\d+<\/td><td>-?\d+<\/td><\/tr>/)
})

test('parseCsv handles quotes and rejects unclosed quotes in strict mode', () => {
  assert.deepEqual(parseCsv('\uFEFFa,"b,""c"""\r\n1,2'), [['a', 'b,"c"'], ['1', '2']])
  assert.throws(() => parseCsv('a,"b\n1,2', { strict: true }), /unclosed quote/)
})
