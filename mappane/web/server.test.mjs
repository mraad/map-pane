// Bridge tests: node --test web/
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serverReady } from '../test/helpers/server-url.mjs'

let PORT
const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url)) // pathname is /C:/... on Windows
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let bridge

const startBridge = async (port = 0, env = {}, options = {}) => {
  const child = spawn(process.execPath, [SERVER, String(port)], {
    env: { ...process.env, CHROME: '/usr/bin/false', MAP_PANE_TOKEN: 'test-token', ...env },
  })
  const ready = await serverReady(child, options)
  return Object.assign(child, ready, ready.url ? { port: Number(new URL(ready.url).port) } : {})
}
const stopBridge = async child => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, 'exit')
  child.kill()
  await exited
}

before(async () => {
  bridge = await startBridge(0, { MAP_PANE_TIMEOUT_MS: '1000', MAP_PANE_JS_TIMEOUT_MS: '200' })
  PORT = bridge.port
})
after(() => stopBridge(bridge))

// node:http, not fetch: fetch will not send a custom Host header.
const call = (method, path, { body, headers = {}, port = PORT } = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, 'x-map-pane-token': 'test-token', ...headers } }, res => {
      let text = ''
      res.on('data', c => (text += c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
const cmd = (op, args = {}, port = PORT) => call('POST', '/cmd', { body: { op, args }, port }).then(res => ({ status: res.status, ...JSON.parse(res.text) }))

// A map page as the bridge sees it: an SSE reader that answers each command with `answer(message)`.
function page({ port = PORT, lastEventId, answer = () => ({ ok: true, result: {} }) } = {}) {
  const messages = []
  const ids = []
  const syncs = []
  let connected
  const ready = new Promise(resolve => { connected = resolve })
  const headers = { host: `127.0.0.1:${port}`, ...(lastEventId ? { 'last-event-id': lastEventId } : {}) }
  const req = request({ host: '127.0.0.1', port, path: '/events?k=test-token', headers }, res => {
    connected()
    res.on('error', () => {})
    let buffer = ''
    res.on('data', chunk => {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        const data = /^data: (.*)$/m.exec(block)
        if (block.includes('\nevent: cursor\n')) {
          ids.push(/^id: (.*)$/m.exec(block)[1])
          continue
        }
        if (block.startsWith('event: sync')) syncs.push(JSON.parse(data[1]))
        if (!data || /^event: /m.test(block)) continue // only unnamed events are commands, as in EventSource.onmessage
        const message = JSON.parse(data[1])
        messages.push(message)
        ids.push(/^id: (.*)$/m.exec(block)?.[1])
        if (message.id != null && !message.replay) {
          Promise.resolve(answer(message)).then(reply => reply && call('POST', '/ack', { body: { id: message.id, tab: message.tab, loginId: message.op === 'login' ? message.id : undefined, ...reply }, port }))
        }
      }
    })
  })
  // A test may stop its bridge before its pages: Windows then resets the open stream (POSIX closes it).
  req.on('error', () => {})
  req.end()
  const until = async check => {
    for (let i = 0; i < 200; i++) {
      if (check()) return
      await sleep(10)
    }
    assert.fail(`Timed out waiting for ${check}`)
  }
  return { messages, ids, syncs, ready, until, close: () => req.destroy() }
}

// Runs first: no page is connected yet.
test('/cmd with no map page answers 503 with the map state', async () => {
  const res = await cmd('go_to', { zoom: 3 })
  assert.equal(res.status, 503)
  assert.equal(res.state.isConnected, false)
})

test('a foreign Host (DNS rebinding) or Origin (other web page) is refused', async () => {
  assert.equal((await call('GET', '/state', { headers: { host: `evil.example:${PORT}` } })).status, 403)
  const crossSite = await call('POST', '/cmd', {
    body: { op: 'add_layer', args: { type: 'geojson', path: '/etc/hosts' } },
    headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
  })
  assert.equal(crossSite.status, 403)
  // An <img src=".../events"> on another site sends no Origin: it must not count as a map page.
  assert.equal((await call('GET', '/events', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await call('GET', '/state', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200)
  assert.equal((await call('GET', '/state', { headers: { 'sec-fetch-site': 'none' } })).status, 200)
  // A link to the map on a web page still opens it.
  assert.equal((await call('GET', '/', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 200)
  assert.equal((await call('GET', '/state', { headers: { origin: `http://127.0.0.1:${PORT}` } })).status, 200)
})

test('over TCP every route but the page files, /api/start, /api/info and /files needs the bridge key', async () => {
  // /events carries the login token and /cmd runs code: another local account must not reach them.
  for (const [method, path] of [['POST', '/cmd'], ['POST', '/clear'], ['GET', '/events'], ['GET', '/state'], ['POST', '/state'], ['POST', '/ack'], ['POST', '/cmd?k=wrong']]) {
    for (const token of ['', 'wrong', 'test-tokeN']) {
      const res = await call(method, path, { body: method === 'POST' ? {} : undefined, headers: { 'x-map-pane-token': token } })
      assert.equal(res.status, 403, `${method} ${path} with "${token}"`)
      assert.match(JSON.parse(res.text).error, new RegExp(`wrong bridge token .* at http://127\\.0\\.0\\.1:${PORT}/`))
    }
  }
  // The page sends it as ?k= (EventSource cannot send headers); callers may use the header.
  assert.equal((await call('GET', '/state?k=test-token', { headers: { 'x-map-pane-token': '' } })).status, 200)
  assert.equal((await call('GET', '/state')).status, 200)
  for (const path of ['/', '/app.js', '/api/start', '/api/info']) {
    assert.equal((await call('GET', path, { headers: { 'x-map-pane-token': '' } })).status, 200, path)
  }
  const info = JSON.parse((await call('GET', '/api/info', { headers: { 'x-map-pane-token': '' } })).text)
  assert.equal(info.page, undefined, 'TCP callers do not learn the page URL')
})

test('a local path is refused when it is no file, and served under a random URL with HEAD and ranges', async () => {
  const tab = page()
  await tab.until(() => tab.messages.length)
  assert.equal((await cmd('add_layer', { type: 'parquet', path: '/no/such/file.parquet' })).status, 400)
  assert.equal((await call('GET', '/files/999/x')).status, 404)

  const path = join(mkdtempSync(join(tmpdir(), 'bridge-')), 'data.parquet')
  writeFileSync(path, '0123456789')
  assert.equal((await cmd('add_layer', { type: 'parquet', path })).status, 200)
  const original = tab.messages.at(-1).args.url
  assert.match(original, /^\/files\/[0-9a-f-]{36}\/data\.parquet$/)
  assert.equal(tab.messages.at(-1).args.path, undefined, 'the page never sees the local path')

  await call('POST', '/clear')
  assert.equal((await call('GET', original)).status, 404)
  assert.equal(readFileSync(path, 'utf8'), '0123456789')
  await cmd('add_layer', { type: 'parquet', path })
  const { url } = tab.messages.at(-1).args
  assert.notEqual(url, original)
  assert.equal((await call('GET', url)).text, '0123456789')
  const head = await call('HEAD', url)
  assert.equal(head.headers['content-length'], '10')
  assert.equal(head.text, '')
  const tail = await call('GET', url, { headers: { range: 'bytes=-3' } })
  assert.equal(tail.status, 206)
  assert.equal(tail.text, '789')
  assert.equal(tail.headers['content-range'], 'bytes 7-9/10')
  const headRange = await call('HEAD', url, { headers: { range: 'bytes=-3' } })
  assert.equal(headRange.status, 206)
  assert.equal(headRange.headers['content-range'], tail.headers['content-range'])
  assert.equal(headRange.headers['content-length'], '3')
  assert.equal(headRange.text, '')
  assert.equal((await call('GET', url, { headers: { range: 'bytes=2-4' } })).text, '234')
  assert.equal((await call('GET', url, { headers: { range: 'bytes=20-' } })).status, 416)
  // Deleted after it was registered: a plain 404 that does not name the local path.
  rmSync(path)
  const gone = await call('GET', url)
  assert.equal(gone.status, 404)
  assert.doesNotMatch(gone.text, /data\.parquet|bridge-/)
  tab.close()
})

test('inline GeoJSON becomes a served file; data on another type is refused', async () => {
  const tab = page()
  await tab.until(() => tab.messages.length)
  const data = { type: 'FeatureCollection', features: [] }
  assert.equal((await cmd('add_layer', { type: 'geojson', data })).status, 200)
  const { url, data: sent } = tab.messages.at(-1).args
  assert.equal(sent, undefined)
  assert.deepEqual(JSON.parse((await call('GET', url)).text), data)
  assert.equal((await cmd('add_layer', { type: 'feature', data })).status, 400)
  tab.close()
})

test('each page connect gets the version stamped on the served page, so a page with old code reloads', async () => {
  const html = (await call('GET', '/app.js')).text
  const version = /const PAGE_VERSION = '([0-9a-f]{12})'/.exec(html)?.[1]
  assert.ok(version, 'the page carries a 12-hex version')
  const stream = await new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: PORT, path: '/events?k=test-token', headers: { host: `127.0.0.1:${PORT}` } }, res => {
      let text = ''
      res.on('data', chunk => {
        text += chunk
        if (/event: version\ndata: .*\n\n/.test(text)) { req.destroy(); resolve(text) } // the whole event, not a chunk of it
      })
    })
    req.on('error', reject)
    req.end()
  })
  assert.match(stream, new RegExp(`event: version\ndata: ${version}\n\n`))
})

test('a new page replays the map; a reconnecting page gets only what it missed; failures and go_to are not replayed', async () => {
  const first = page({ answer: m => (m.op === 'remove_layer' ? { ok: false, error: 'no layer' } : { ok: true, result: {} }) })
  await first.until(() => first.messages.length)
  await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [1, 2] } })
  await cmd('go_to', { zoom: 4 })
  assert.equal((await cmd('remove_layer', { id: 'nope' })).status, 422)
  const lastId = first.ids.at(-1)
  first.close()

  const fresh = page()
  await fresh.until(() => fresh.syncs.length)
  assert.equal(fresh.messages[0].op, 'reset')
  const replayed = fresh.messages.filter(m => m.replay && m.id != null)
  assert.ok(replayed.every(m => m.op === 'add_layer' || m.op === 'add_graphic'), replayed.map(m => m.op).join())
  const graphic = replayed.find(m => m.op === 'add_graphic')
  assert.equal(graphic.layerId, `L${graphic.id}`, 'the bridge names new layers, the same on every page')

  await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [3, 4] } })
  const back = page({ lastEventId: lastId })
  await back.until(() => back.syncs.length)
  assert.deepEqual(back.messages.map(m => m.op), ['add_graphic'], 'only the command sent after it left')
  fresh.close()
  back.close()
})

test('run_js is saved and replayed with a layer id, except when it is readOnly', async () => {
  const first = page({ answer: m => ({ ok: true, result: { value: m.args.code } }) })
  await first.until(() => first.messages.length)
  assert.equal((await cmd('run_js', { code: 'map.add(x)' })).result.value, 'map.add(x)')
  await cmd('run_js', { code: 'return 1', readOnly: true })
  const fresh = page()
  await fresh.until(() => fresh.syncs.length)
  const replayed = fresh.messages.filter(m => m.op === 'run_js')
  assert.deepEqual(replayed.map(m => [m.args.code, m.replay, m.layerId]), [['map.add(x)', true, `L${replayed[0].id}`]])
  first.close()
  fresh.close()
})

test('run_js code that froze its page is not saved: a later page does not run it', async () => {
  const frozen = page({ answer: () => undefined })
  await frozen.until(() => frozen.messages.length)
  const res = await cmd('run_js', { code: 'while (true) {}' })
  assert.equal(res.status, 422)
  assert.match(res.error, /blocks the page.*not saved/)
  frozen.close()
  const fresh = page()
  await fresh.until(() => fresh.syncs.length)
  assert.ok(!fresh.messages.some(m => m.args?.code === 'while (true) {}'), 'the frozen code is not replayed')
  fresh.close()
})

test('a page that opens while run_js is pending does not run it; other pending commands still replay', async () => {
  const busy = page({ answer: m => (m.op === 'run_js' ? sleep(150).then(() => ({ ok: true, result: {} })) : { ok: true, result: {} }) })
  await busy.until(() => busy.messages.length)
  const running = cmd('run_js', { code: 'slow()' })
  await busy.until(() => busy.messages.some(m => m.args?.code === 'slow()'))
  assert.ok(Number.isFinite(busy.messages.find(m => m.args?.code === 'slow()').expiresAt), 'a live command carries the bridge deadline')
  const fresh = page()
  try {
    await fresh.until(() => fresh.syncs.length)
    assert.ok(!fresh.messages.some(m => m.args?.code === 'slow()'), 'the pending run_js is not replayed')
    const later = cmd('add_graphic', { geometry: { type: 'Point', coordinates: [1, 1] }, layer: 'After slow' })
    assert.equal((await running).status, 200)
    await later
    // It succeeded: the page that skipped it rebuilds the map in log order.
    await fresh.until(() => fresh.syncs.length === 2)
    const again = fresh.messages.slice(fresh.messages.findLastIndex(m => m.op === 'reset'))
    const at = find => again.findIndex(find)
    assert.ok(at(m => m.replay && m.args?.code === 'slow()') > 0)
    assert.ok(at(m => m.args?.layer === 'After slow') > at(m => m.args?.code === 'slow()'), 'in log order')
    assert.equal(busy.messages.filter(m => m.op === 'reset').length, 1, 'the page that ran it is left alone')
    assert.match(fresh.ids[fresh.messages.findLastIndex(m => m.op === 'reset')], /:0:\d+$/, 'a drop during the replay restarts it')
  } finally {
    busy.close()
    fresh.close()
  }
})

test('the first page that succeeds answers, even when another page failed first', async () => {
  const failing = page({ answer: () => ({ ok: false, error: 'broken page' }) })
  const slow = page({ answer: () => sleep(100).then(() => ({ ok: true, result: { from: 'slow' } })) })
  await failing.until(() => failing.messages.length)
  await slow.until(() => slow.messages.length)
  const res = await cmd('clear_graphics')
  assert.equal(res.status, 200)
  assert.deepEqual(res.result, { from: 'slow' })
  slow.close()
  await sleep(100) // the bridge sees the close
  const alone = await cmd('clear_graphics')
  assert.equal(alone.error, 'broken page', 'with every page failed, the error answers')
  failing.close()
})

test('save_webmap runs on one page and never fails over after an error or disconnect', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const { port } = own
  const save = title => cmd('save_webmap', { title }, port)
  let outcome = 'success'
  const first = page({ port, answer: m => {
    if (m.op !== 'save_webmap') return { ok: true }
    if (outcome === 'disconnect') { first.close(); return undefined }
    return outcome === 'success' ? { ok: true, result: { id: 'one-item' } } : { ok: false, error: 'save failed' }
  } })
  await first.ready
  t.after(() => first.close())
  assert.match((await save('Signed out')).error, /needs a sign-in/)
  await cmd('login', { token: 'test' }, port)
  const second = page({ port })
  t.after(() => second.close())
  await second.until(() => second.syncs.length)
  const { loginId } = second.messages.find(m => m.op === 'login')
  await call('POST', '/ack', { port, body: { tab: second.syncs[0].tab, loginId, ok: true } })
  const saved = await save('One item')
  assert.equal(saved.status, 200)
  assert.equal(saved.result.id, 'one-item')
  outcome = 'failure'
  assert.equal((await save('Failed item')).error, 'save failed')
  outcome = 'disconnect'
  const closed = await save('Uncertain item')
  assert.equal(closed.status, 422)
  assert.match(closed.error, /target map page closed/)
  await cmd('extent', {}, port)
  await second.until(() => second.messages.some(m => m.op === 'extent'))
  assert.ok(second.messages.some(m => m.op === 'extent'), 'the other page remains connected')
  assert.equal(second.messages.filter(m => m.op === 'save_webmap').length, 0)
})

test('save requires every retained change and leaves other pages free to pan', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const { port } = own
  const open = name => {
    const tab = page({ port, answer: m => m.args?.fail === name || m.args?.fail === 'both'
      ? { ok: false, error: 'load failed' }
      : { ok: true, result: name, state: { layers: [], center: [0, 0] } } })
    t.after(() => tab.close())
    return tab
  }
  const first = open('first')
  await first.ready
  const second = open('second')
  await second.ready
  await cmd('login', {}, port)
  await cmd('add_layer', { fail: 'first' }, port)
  const save = () => cmd('save_webmap', {}, port)
  assert.equal((await save()).result, 'second')
  const stateId = first.messages.find(m => m.op === 'add_layer').id
  await call('POST', '/state', { port, body: { stateId, state: { layers: [], center: [1, 2] } } })
  assert.deepEqual(JSON.parse((await call('GET', '/state', { port })).text).center, [1, 2])
  await cmd('add_layer', { fail: 'second' }, port)
  assert.match((await save()).error, /applied all map changes/)
  await call('POST', '/clear', { port })
  assert.equal((await cmd('add_layer', { fail: 'both' }, port)).status, 422)
  assert.equal((await save()).status, 200)
})

// A page's confirmation after its queue drained: the ids it applied, for everything sent up to the sync.
const confirm = (tab, applied, port) => {
  const { tab: id, upTo } = tab.syncs.at(-1)
  return call('POST', '/ack', { port, body: { tab: id, ok: true, applied, upTo } })
}

test('a command that fails on every page after its timeout leaves the log and frees the save', async t => {
  const own = await startBridge(0, { MAP_PANE_TIMEOUT_MS: '200' })
  t.after(() => stopBridge(own))
  const { port } = own
  const open = () => {
    const tab = page({ port, answer: m => (m.op === 'set_basemap' ? undefined : { ok: true, result: {} }) })
    t.after(() => tab.close())
    return tab
  }
  const tabs = [open(), open()]
  await Promise.all(tabs.map(tab => tab.ready))
  await cmd('login', {}, port)
  assert.equal((await cmd('set_basemap', { basemap: 'slow' }, port)).timedOut, true)
  const save = () => cmd('save_webmap', {}, port)
  const late = (tab, ok) => {
    const { id, tab: tabId } = tab.messages.findLast(m => m.op === 'set_basemap')
    return call('POST', '/ack', { port, body: { id, tab: tabId, ok, error: 'did not load' } })
  }
  await late(tabs[0], false)
  assert.match((await save()).error, /applied all map changes/, 'the other page may still finish it')
  // A page that opens now and cannot replay it must not decide alone, but must not hold it either.
  const joined = open()
  await joined.until(() => joined.syncs.length)
  await late(tabs[1], false)
  assert.match((await save()).error, /applied all map changes/, 'the new page has not answered')
  await confirm(joined, [], port)
  assert.equal((await save()).status, 200)
  const later = open()
  await later.until(() => later.syncs.length)
  assert.ok(!later.messages.some(m => m.op === 'set_basemap'), 'not replayed')

  // Applied once, even late: a page that cannot replay it never removes it.
  assert.equal((await cmd('set_basemap', { basemap: 'kept' }, port)).timedOut, true)
  await late(tabs[0], true)
  for (const tab of [tabs[1], joined, later]) await late(tab, false)
  tabs[0].close()
  await sleep(50)
  const last = open()
  await last.until(() => last.syncs.length)
  assert.ok(last.messages.some(m => m.args?.basemap === 'kept'))
})

test('a removed layer whose source is gone does not block the save on a new page', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const { port } = own
  const answer = m => ({ ok: true, result: m.op === 'remove_layer' ? { removed: `L${m.args.real}` } : {} })
  const old = page({ port, answer })
  t.after(() => old.close())
  await old.ready
  await cmd('login', {}, port)
  const add = async () => {
    await cmd('add_layer', { type: 'geojson', url: 'https://example.com/x.json' }, port)
    return old.messages.findLast(m => m.op === 'add_layer').id
  }
  const first = await add()
  await cmd('remove_layer', { id: 'Cities', real: first }, port)
  // A numeric reorder while the layer was there can replay differently without it: its add stays required.
  const second = await add()
  await cmd('reorder_layer', { id: 'L9', index: 1 }, port)
  const unordered = old.messages.findLast(m => m.op === 'reorder_layer').id
  await cmd('remove_layer', { id: 'Cities', real: second }, port)
  const fresh = page({ port, answer })
  t.after(() => fresh.close())
  await fresh.until(() => fresh.syncs.length)
  const removes = fresh.messages.filter(m => m.op === 'remove_layer')
  assert.deepEqual(removes.map(m => m.args.id), [`L${first}`, `L${second}`], 'replayed by id, not by title')
  old.close()
  await sleep(50)
  await call('POST', '/ack', { port, body: { tab: fresh.syncs[0].tab, ok: true, loginId: fresh.messages.find(m => m.op === 'login').loginId } })
  const save = () => cmd('save_webmap', {}, port)
  await confirm(fresh, [unordered, ...removes.map(m => m.id)], port)
  assert.match((await save()).error, /applied all map changes/)
  await confirm(fresh, [second], port)
  assert.equal((await save()).status, 200, 'the first add was never confirmed, and need not be')
})

test('a layer that no page can load is named by the save and can be removed', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const { port } = own
  // Adds load on the first page only, as if the URL went away; nobody else has the layer to remove.
  const answers = { add_layer: { ok: true, result: {} }, set_basemap: { ok: true, result: {} }, reorder_layer: { ok: true, result: { layerId: 'L9', order: ['L9', 'L8'] } } }
  const first = page({ port, answer: m => answers[m.op] ?? { ok: true, result: {} } })
  await first.ready
  await cmd('login', {}, port)
  await cmd('set_basemap', { basemap: 'gone' }, port)
  await cmd('set_basemap', { basemap: 'osm' }, port)
  await cmd('add_layer', { type: 'geojson', url: 'https://example.com/a.json?token=secret' }, port)
  await cmd('reorder_layer', { id: 'Nine', index: 1 }, port)
  const { id } = first.messages.find(m => m.op === 'add_layer')
  first.close()
  const fresh = page({ port, answer: m => (m.op === 'remove_layer' ? { ok: false, error: 'no layer' } : { ok: true, result: {} }) })
  t.after(() => fresh.close())
  await fresh.until(() => fresh.syncs.length)
  const reorder = fresh.messages.find(m => m.op === 'reorder_layer')
  assert.deepEqual(reorder.args, { id: 'L9', index: 1, order: ['L9', 'L8'] }, 'replayed by the order it gave')
  const osm = fresh.messages.find(m => m.args?.basemap === 'osm').id
  await call('POST', '/ack', { port, body: { tab: fresh.syncs[0].tab, ok: true, loginId: fresh.messages.find(m => m.op === 'login').loginId } })
  await confirm(fresh, [osm, reorder.id], port)
  const save = () => cmd('save_webmap', {}, port)
  const { error } = await save()
  assert.ok(error.includes(`map changes: L${id} (https://example.com/a.json). `), error) // not the replaced basemap, no token
  assert.ok(error.includes(`remove L${id}`))
  assert.equal((await cmd('remove_layer', { id: 'L999' }, port)).status, 422, 'an unknown id is still an error')
  const removed = await cmd('remove_layer', { id: `L${id}` }, port)
  assert.deepEqual([removed.status, removed.result], [200, { removed: `L${id}` }])
  assert.equal((await save()).status, 200)
  const later = page({ port })
  t.after(() => later.close())
  await later.until(() => later.syncs.length)
  assert.ok(!later.messages.some(m => ['add_layer', 'remove_layer'].includes(m.op)))
})

test('the timeout error names the browser connection limit when six pages are open', async t => {
  const own = await startBridge(0, { MAP_PANE_TIMEOUT_MS: '100' })
  t.after(() => stopBridge(own))
  const open = async () => {
    const tab = page({ port: own.port, answer: () => undefined })
    t.after(() => tab.close())
    await tab.ready
  }
  for (let i = 0; i < 5; i++) await open()
  assert.doesNotMatch((await cmd('extent', {}, own.port)).error, /close some map tabs/)
  await open()
  assert.match((await cmd('extent', {}, own.port)).error, /6 map pages are open.*close some map tabs/)
})

test('a failed live login does not advance the reconnect cursor', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const { port } = own
  const failing = page({ port, answer: () => ({ ok: false, error: 'offline' }) })
  const good = page({ port })
  t.after(() => { failing.close(); good.close() })
  await Promise.all([failing.ready, good.ready])
  assert.equal((await cmd('login', { token: 'current' }, port)).status, 200)
  await failing.until(() => failing.messages.some(m => m.op === 'login'))
  const cursor = failing.ids.at(-1)
  assert.equal(cursor.split(':')[2], '0')
  failing.close()
  const back = page({ port, lastEventId: cursor })
  t.after(() => back.close())
  await back.until(() => back.syncs.length)
  assert.equal(back.messages.find(m => m.op === 'login').args.token, 'current')
})

test('a slow GeoPackage and a quick command get increasing delivery ids and reconnect without duplicates', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'map-order-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'data.gpkg')
  const db = new DatabaseSync(file)
  try { db.exec(readFileSync(new URL('../test/fixtures/vector.sql', import.meta.url), 'utf8')) } finally { db.close() }
  let respond, accepted
  let arrived = new Promise(resolve => { accepted = resolve })
  const server = createServer((req, res) => {
    respond = () => res.end(readFileSync(file))
    accepted()
  })
  t.after(() => { server.closeAllConnections(); server.close() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const downloadUrl = `http://127.0.0.1:${server.address().port}/data.gpkg`
  const tab = page()
  t.after(() => tab.close())
  await tab.ready
  const slow = cmd('geopackage', { url: downloadUrl })
  await arrived
  const fast = await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [1, 2] }, layer: 'During download' })
  assert.equal(fast.status, 200)
  respond()
  assert.equal((await slow).status, 200)
  const delivered = tab.messages.filter(m => m.id != null && !m.replay)
  assert.deepEqual(delivered.map(m => m.op), ['add_graphic', 'graphics'])
  assert.ok(delivered[0].id < delivered[1].id)
  const back = page({ lastEventId: tab.ids.at(-1) })
  t.after(() => back.close())
  await back.ready
  await cmd('extent')
  await back.until(() => back.messages.some(m => m.op === 'extent'))
  assert.deepEqual(back.messages.map(m => m.op), ['extent'])
  arrived = new Promise(resolve => { accepted = resolve })
  const abandoned = cmd('geopackage', { url: downloadUrl })
  await arrived
  back.close()
  tab.close()
  for (let i = 0; i < 100 && JSON.parse((await call('GET', '/state')).text).isConnected; i++) await sleep(10)
  respond()
  assert.equal((await abandoned).status, 503)
  const fresh = page()
  t.after(() => fresh.close())
  await fresh.ready
  await cmd('extent')
  await fresh.until(() => fresh.messages.some(m => m.op === 'extent'))
  assert.equal(fresh.messages.filter(m => m.op === 'graphics').length, 1)
  arrived = new Promise(resolve => { accepted = resolve })
  const cleared = cmd('geopackage', { url: downloadUrl })
  await arrived
  await call('POST', '/clear')
  respond()
  assert.match((await cleared).error, /cleared during preparation/)
  const later = page()
  t.after(() => later.close())
  await later.until(() => later.syncs.length)
  assert.ok(!later.messages.some(m => m.op === 'graphics'))
})

test('a page that failed and then closed does not decide for a page that has not answered yet', async t => {
  const failing = page({ answer: () => { setTimeout(() => failing.close(), 20); return { ok: false, error: 'broken page' } } })
  const slow = page({ answer: () => sleep(200).then(() => ({ ok: true, result: { from: 'slow' } })) })
  t.after(() => { failing.close(); slow.close() })
  await failing.ready
  await slow.ready
  const res = await cmd('clear_graphics')
  assert.equal(res.status, 200)
  assert.deepEqual(res.result, { from: 'slow' })
})

test('a page that replayed a pending command keeps it in the log when the page it was sent to closes', async t => {
  const first = page({ answer: () => undefined })
  t.after(() => first.close())
  await first.ready
  const pending = cmd('add_graphic', { geometry: { type: 'Point', coordinates: [7, 8] }, layer: 'Replayed' })
  await first.until(() => first.messages.some(m => m.args?.layer === 'Replayed'))
  const joined = page({ answer: () => undefined })
  t.after(() => joined.close())
  await joined.until(() => joined.messages.some(m => m.replay && m.args?.layer === 'Replayed'))
  first.close()
  const res = await pending
  assert.equal(res.timedOut, true, 'the joined page holds it open until the timeout')
  joined.close()
  const later = page()
  t.after(() => later.close())
  await later.until(() => later.messages.some(m => m.args?.layer === 'Replayed'))
  assert.ok(later.messages.some(m => m.replay && m.args?.layer === 'Replayed'))
})

test('a pending command a page replayed stays in the log after that page disconnects and the target closes', async t => {
  const first = page({ answer: () => undefined })
  t.after(() => first.close())
  await first.ready
  const pending = cmd('add_graphic', { geometry: { type: 'Point', coordinates: [9, 9] }, layer: 'Dropped joiner' })
  await first.until(() => first.messages.some(m => m.args?.layer === 'Dropped joiner'))
  const joined = page()
  await joined.until(() => joined.messages.some(m => m.replay && m.args?.layer === 'Dropped joiner'))
  joined.close()
  await sleep(50) // the bridge sees the close
  first.close()
  const res = await pending
  assert.equal(res.status, 422)
  assert.match(res.error, /target map page closed/)
  const later = page()
  t.after(() => later.close())
  await later.until(() => later.messages.some(m => m.args?.layer === 'Dropped joiner'))
  assert.ok(later.messages.some(m => m.replay && m.args?.layer === 'Dropped joiner'))
})

test('a command no page answered in time stays in the log: it may still finish, so later pages replay it', async () => {
  const silent = page({ answer: () => undefined })
  await silent.until(() => silent.messages.length)
  const res = await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [5, 6] }, layer: 'Slow' })
  assert.equal(res.status, 422)
  assert.match(res.error, /did not answer in 1000 ms/)
  silent.close()
  const later = page()
  await later.until(() => later.messages.some(m => m.args?.layer === 'Slow'))
  assert.ok(later.messages.some(m => m.replay && m.args?.layer === 'Slow'))
  later.close()
})

test('a command one page refused and another never answered stays in the log: the slow page may still finish it', async () => {
  const refusing = page({ answer: m => (m.args?.layer === 'Split' ? { ok: false, error: 'refused' } : { ok: true, result: {} }) })
  const silent = page({ answer: () => undefined })
  await refusing.until(() => refusing.messages.length)
  await silent.until(() => silent.messages.length)
  const res = await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [7, 8] }, layer: 'Split' })
  assert.equal(res.status, 422)
  assert.match(res.error, /^refused; another map page did not answer in 1000 ms and may still finish it/, 'the first error answers, with the timeout')
  assert.equal(res.timedOut, true)
  refusing.close()
  silent.close()
  const later = page()
  await later.until(() => later.messages.some(m => m.args?.layer === 'Split'))
  assert.ok(later.messages.some(m => m.replay && m.args?.layer === 'Split'))
  later.close()
})

test('a page that opens after a login gets the login first, then the log', async t => {
  // Its own bridge: the login stays in memory and would reach every later test's pages.
  const own = await startBridge()
  t.after(() => stopBridge(own))
  // Holds back its answer to T3 until `release`, so another page connects while that login is pending.
  let release
  const held = new Promise(resolve => { release = resolve })
  const first = page({ port: own.port, answer: m => (m.args?.token === 'T3' ? held.then(() => ({ ok: true, result: {} })) : { ok: true, result: {} }) })
  t.after(() => first.close())
  await first.until(() => first.messages.length)
  assert.equal((await cmd('login', { token: 'T1', userId: 'u1' }, own.port)).status, 200)
  assert.equal((await cmd('set_basemap', { basemap: 'arcgis/navigation' }, own.port)).status, 200)
  const later = page({ port: own.port })
  t.after(() => later.close())
  await later.until(() => later.messages.some(m => m.op === 'set_basemap'))
  const ops = later.messages.map(m => m.op)
  assert.equal(later.messages.find(m => m.op === 'login').args.token, 'T1')
  assert.ok(ops.indexOf('login') < ops.indexOf('set_basemap'), ops.join(' '))
  later.close()
  const cursor = later.ids.at(-1)
  assert.equal((await cmd('login', { token: 'T2' }, own.port)).status, 200)
  await cmd('set_basemap', { basemap: 'osm' }, own.port)
  const back = page({ port: own.port, lastEventId: cursor })
  t.after(() => back.close())
  await back.until(() => back.messages.some(m => m.op === 'set_basemap'))
  assert.deepEqual(back.messages.map(m => m.op), ['login', 'set_basemap'])
  assert.equal(back.messages[0].args.token, 'T2')
  back.close()
  // A page that joins during T3 gets T2 first, then T3 as soon as it succeeds.
  const login = cmd('login', { token: 'T3' }, own.port)
  await first.until(() => first.messages.some(m => m.args?.token === 'T3'))
  const mid = page({ port: own.port })
  t.after(() => mid.close())
  await mid.until(() => mid.messages.some(m => m.op === 'login'))
  release()
  assert.equal((await login).status, 200)
  await cmd('set_basemap', { basemap: 'topo' }, own.port)
  await mid.until(() => mid.messages.some(m => m.args?.basemap === 'topo'))
  assert.deepEqual(mid.messages.filter(m => m.op === 'login').map(m => m.args.token), ['T2', 'T3'])
  first.close()
  await sleep(50)
  assert.match((await cmd('save_webmap', {}, own.port)).error, /confirmed/)
  const { tab } = mid.syncs.at(-1)
  const { loginId } = mid.messages.find(m => m.args?.token === 'T3')
  await call('POST', '/ack', { port: own.port, body: { tab, loginId, applied: mid.messages.filter(m => m.replay && m.id).map(m => m.id), ok: true } })
  assert.equal((await cmd('save_webmap', {}, own.port)).status, 200)
  mid.close()
  const again = page({ port: own.port, lastEventId: mid.ids.at(-1) })
  t.after(() => again.close())
  await again.until(() => again.syncs.length)
  assert.ok(!again.messages.some(m => m.op === 'login'), 'the page already got T3')
})

test('a failed login replay retries on reconnect without repeating the layers', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const { port } = own
  const first = page({ port })
  t.after(() => first.close())
  await first.ready
  await cmd('login', { token: 'test' }, port)
  await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [1, 2] } }, port)
  first.close()

  const failed = page({ port })
  t.after(() => failed.close())
  await failed.until(() => failed.syncs.length)
  const { tab, loginId } = failed.messages.find(m => m.op === 'login')
  assert.equal(tab, failed.syncs[0].tab)
  const cursor = failed.ids.at(-1)
  assert.equal(cursor.split(':')[2], '0', 'already delivered events must not claim login success')
  await call('POST', '/ack', { port, body: { tab, loginId, ok: false, error: 'refresh failed' } })
  assert.match((await cmd('save_webmap', {}, port)).error, /confirmed/)
  failed.close()

  const back = page({ port, lastEventId: cursor })
  t.after(() => back.close())
  await back.until(() => back.syncs.length)
  assert.deepEqual(back.messages.map(m => m.op), ['login'])
  assert.equal(back.messages[0].loginId, loginId)
  await call('POST', '/ack', { port, body: { tab: back.syncs[0].tab, loginId, applied: [], ok: true } })
  assert.match((await cmd('save_webmap', {}, port)).error, /applied all map changes/)
  await call('POST', '/ack', { port, body: { tab: back.syncs[0].tab, loginId, applied: failed.messages.filter(m => m.id).map(m => m.id), ok: true } })
  assert.equal((await cmd('save_webmap', {}, port)).status, 200)
})

test('two reconnects retain the login cursor without replaying the same login', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  let cursor
  for (const op of ['login', 'extent', 'extent']) {
    const tab = page({ port: own.port, lastEventId: cursor })
    t.after(() => tab.close())
    await tab.ready
    await cmd(op, {}, own.port)
    if (op === 'login') await tab.until(() => tab.ids.at(-1)?.endsWith(':1'))
    await tab.until(() => tab.messages.some(m => m.op === op))
    if (cursor) assert.deepEqual(tab.messages.map(m => m.op), ['extent'])
    cursor = tab.ids.at(-1)
    assert.ok(cursor)
    tab.close()
  }
})

test('a slow older login cannot replace a newer successful login in replay', async t => {
  const own = await startBridge()
  t.after(() => stopBridge(own))
  const openPage = (options = {}) => {
    const tab = page({ port: own.port, ...options })
    t.after(() => tab.close())
    return tab
  }
  const first = openPage({ answer: () => null })
  await first.until(() => first.messages.length)
  const older = cmd('login', { token: 'older' }, own.port)
  await first.until(() => first.messages.some(m => m.op === 'login'))
  const { id, tab } = first.messages.at(-1)

  const second = openPage()
  await second.until(() => second.messages.length)
  assert.equal((await cmd('login', { token: 'newer' }, own.port)).status, 200)
  await call('POST', '/ack', { port: own.port, body: { id, tab, ok: true } })
  assert.equal((await older).status, 200)

  const later = openPage()
  await later.until(() => later.messages.some(m => m.op === 'login'))
  assert.equal(later.messages.find(m => m.op === 'login')?.args.token, 'newer')
})

test('overlapping screenshots are written to distinct PNG files', async t => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const tab = page({ answer: ({ args: { width } }) => ({
    ok: true,
    result: { dataUrl: `data:image/png;base64,${Buffer.concat([png, Buffer.of(width)]).toString('base64')}`, width, height: 4 },
  }) })
  t.after(() => tab.close())
  await tab.until(() => tab.messages.length)
  const widths = [8, 9, 10, 11, 12, 13, 14, 15]
  const replies = await Promise.all(widths.map(width => cmd('screenshot', { width })))
  assert.equal(new Set(replies.map(({ result }) => result.path)).size, widths.length)
  for (const [i, { result }] of replies.entries()) {
    assert.match(result.path, /\.png$/)
    assert.equal(result.width, widths[i])
    assert.deepEqual(readFileSync(result.path), Buffer.concat([png, Buffer.of(widths[i])]))
  }
})

test('/clear empties the map: open pages reset, and a page that reconnects with an old id starts over too', async () => {
  const open = page()
  await open.until(() => open.messages.length)
  await cmd('add_graphic', { geometry: { type: 'Point', coordinates: [7, 8] } })
  await cmd('add_layer', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  const inline = open.messages.findLast(m => m.op === 'add_layer').args.url
  assert.equal((await call('GET', inline)).status, 200)
  const lastId = open.ids.at(-1)
  open.close()
  const watching = page()
  await watching.until(() => watching.messages.some(m => m.op === 'add_layer'))
  watching.messages.length = 0
  // The page reports its layers, as a real one does after a command.
  await watching.until(() => watching.syncs.length)
  await call('POST', '/state', { body: { stateId: Number(lastId.split(':')[1]), state: { layers: [{ id: 'L1', title: 'Graphics', type: 'graphics', count: 1 }], center: [7, 8], zoom: 6 } } })

  assert.equal((await call('POST', '/clear', { headers: { 'x-map-pane-token': '' } })).status, 403, 'the token is required')
  assert.equal(JSON.parse((await call('GET', '/state')).text).layers.length, 1, 'a refused clear changes nothing')
  const res = await call('POST', '/clear')
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.text).state, { layers: [], center: [7, 8], zoom: 6, isConnected: true }, 'layers gone, view kept')
  await watching.until(() => watching.messages.length)
  assert.deepEqual(watching.messages.map(m => m.op), ['reset'])
  assert.equal((await call('GET', inline)).status, 404, 'the inline GeoJSON file of a cleared layer is gone')

  const back = page({ lastEventId: lastId })
  await back.until(() => back.syncs.length)
  assert.deepEqual(back.messages.filter(m => m.op !== 'go_to').map(m => m.op), ['reset'], 'nothing from before the clear')
  watching.close()
  back.close()
})

test('a command acknowledged after clear still answers without restoring the old layers', async t => {
  const open = page({ answer: () => null })
  t.after(() => open.close())
  await open.until(() => open.messages.length)
  const adding = cmd('add_graphic', { geometry: { type: 'Point', coordinates: [7, 8] } })
  await open.until(() => open.messages.some(m => m.op === 'add_graphic'))
  const { id, tab, layerId } = open.messages.at(-1)
  assert.equal((await call('POST', '/clear')).status, 200)
  await call('POST', '/ack', { body: { id, tab, ok: true, state: { layers: [{ id: layerId }] } } })
  const reply = await adding
  assert.equal(reply.status, 200)
  assert.deepEqual(reply.state.layers, [])
  assert.deepEqual(JSON.parse((await call('GET', '/state')).text).layers, [])
})

test('a bridge that cannot get its port says so and exits', { timeout: 15000 }, async () => {
  const second = await startBridge(PORT, {}, { allowDown: true })
  assert.equal(second.down, `port ${PORT} is held by another program`)
  assert.equal(second.url, undefined)
  await stopBridge(second)
})

test('a timeout that is zero or not a number keeps the 15 s default', async () => {
  const odd = await startBridge(0, { MAP_PANE_TIMEOUT_MS: 'abc' })
  const slow = page({ port: odd.port, answer: () => sleep(300).then(() => ({ ok: true, result: {} })) })
  await slow.until(() => slow.messages.length)
  assert.equal((await cmd('clear_graphics', {}, odd.port)).status, 200)
  slow.close()
  await stopBridge(odd)
})

test('a page that closes without answering does not hold up the others: the error answers at once', async () => {
  const failing = page({ answer: () => ({ ok: false, error: 'broken page' }) })
  const silent = page({ answer: () => undefined })
  await failing.until(() => failing.messages.length)
  await silent.until(() => silent.messages.length)
  const t0 = Date.now()
  setTimeout(() => silent.close(), 100)
  const res = await cmd('clear_graphics')
  assert.equal(res.error, 'broken page')
  assert.ok(Date.now() - t0 < 700, `answered in ${Date.now() - t0} ms, not at the 1000 ms timeout`)
  failing.close()

  const last = page({ answer: () => undefined })
  await last.until(() => last.messages.length)
  setTimeout(() => last.close(), 100)
  assert.equal((await cmd('clear_graphics')).error, 'every target map page closed before it answered')
})

test('inline GeoJSON of a layer every page refused is no longer served', async () => {
  const refusing = page({ answer: m => (m.op === 'add_layer' ? { ok: false, error: 'bad layer' } : { ok: true, result: {} }) })
  await refusing.until(() => refusing.messages.length)
  const res = await cmd('add_layer', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  assert.equal(res.error, 'bad layer')
  const url = refusing.messages.find(m => m.op === 'add_layer')?.args.url
  assert.match(url, /^\/files\/.+\.geojson$/)
  assert.equal((await call('GET', url)).status, 404)
  refusing.close()
})

test('late answers and manual reports cannot replace newer state', async t => {
  const fast = page({ answer: m => ({ ok: true, state: { layers: [m.id] } }) })
  const slow = page({ answer: () => null })
  t.after(() => { fast.close(); slow.close() })
  await Promise.all([fast.ready, slow.ready])
  await cmd('extent')
  const latest = await cmd('extent')
  await slow.until(() => slow.messages.some(m => m.op === 'extent'))
  const { id, tab } = slow.messages.find(m => m.op === 'extent')
  const state = { layers: [id] }
  await call('POST', '/ack', { body: { id, tab, ok: true, state } })
  await call('POST', '/state', { body: { stateId: id, state } })
  assert.deepEqual(JSON.parse((await call('GET', '/state')).text), latest.state)
  await call('POST', '/clear')
  await call('POST', '/state', { body: { stateId: id + 1, state } })
  assert.deepEqual(JSON.parse((await call('GET', '/state')).text).layers, [])
})

test('a page that skipped pending JavaScript cannot delay its error', async t => {
  const original = page({ answer: () => null })
  t.after(() => original.close())
  await original.ready
  const running = cmd('run_js', { code: 'throw Error()' })
  await original.until(() => original.messages.some(m => m.op === 'run_js'))
  const { id, tab } = original.messages.at(-1)
  const fresh = page()
  t.after(() => fresh.close())
  await fresh.ready
  await call('POST', '/ack', { body: { id, tab, ok: false, error: 'script failed' } })
  assert.equal((await running).error, 'script failed')
})
