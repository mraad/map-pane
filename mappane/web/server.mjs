// Bridge between the agents and the pages that show the map (Kitty pane, browser window, any tab).
// Callers: bin/map-command over a private Unix socket (mode 0600), or TCP with the bridge key (below).
// POST /cmd {op, args} -> waits for a page's answer. A local `path` (or inline GeoJSON `data`) is
// served here under a random URL; only such files are served, never an arbitrary path.
// Page: GET /events (SSE), POST /ack (a command's answer), POST /state (manual pan or layer change).
// POST /clear empties the map (every layer gone, default basemap, view kept), with or without a page open.
//
// Every page shows the same map: the bridge keeps a log of the commands that change it and replays the log
// to each page that connects (SSE ids `<epoch>:<n>:<login id>`, so a reconnecting page gets only what it missed).
// The log lives in memory: a new bridge starts with an empty map.
import { createServer } from 'node:http'
import { chmodSync, createReadStream, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream'
import { text } from 'node:stream/consumers'

import { startView } from './commands.js'
import { commandSocket, registerPipe, socketDir, unregisterPipe } from '../cli/command.mjs'
import { IS_WINDOWS, isOwnConnection } from '../cli/platform.mjs'

// 0 lets the OS choose a free port.
const PORT = Number(process.argv[2] ?? process.env.PORT ?? 0)
// The page's files, read once. An open page keeps its code across bridge restarts: each connect sends this
// version (a hash of every file), and a page with another one reloads.
const PAGE_FILES = ['index.html', 'app.js', 'map-commands.js', 'commands.js', 'geojson.js']
const SOURCES = Object.fromEntries(PAGE_FILES.map(name => [name, readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')]))
const PAGE_VERSION = createHash('sha256').update(PAGE_FILES.map(name => SOURCES[name]).join('\0')).digest('hex').slice(0, 12)
const PAGE = { ...SOURCES, 'app.js': SOURCES['app.js'].replace('__PAGE_VERSION__', PAGE_VERSION) }
// Inline GeoJSON and screenshots are written here; the folder goes when the bridge stops.
const DATA = mkdtempSync(join(tmpdir(), 'map-pane-data-'))
// Bad MAP_PANE_* start variables stop the bridge before it listens.
let START
try {
  START = startView(process.env)
} catch (err) {
  process.stdout.write(`BRIDGE down ${err.message}\n`, () => {
    rmSync(DATA, { recursive: true, force: true })
    process.exit(1)
  })
}
// A large local file or a slow service can take a while to load; the rest is quick.
// A duration from the environment; zero, negative or not a number keeps the default (Node runs a NaN timer in 1 ms).
const msFromEnv = (name, fallback) => (Number(process.env[name]) > 0 ? Number(process.env[name]) : fallback)
// run_js: above the page's own 60 s deadline, so a page that still runs answers first.
// MAP_PANE_JS_TIMEOUT_MS is for the tests only (a frozen page in 0.2 s, not 65 s): a value under 60 s breaks that rule.
const TIMEOUT_MS = { add_layer: 60000, graphics: 60000, save_webmap: 60000, zoom: 30000, screenshot: 30000, run_js: msFromEnv('MAP_PANE_JS_TIMEOUT_MS', 65000) }
const DEFAULT_TIMEOUT_MS = msFromEnv('MAP_PANE_TIMEOUT_MS', 15000)
// Ops that do not change what the map holds: never logged, never replayed. login is replayed from memory instead.
const UNLOGGED_OPS = new Set(['go_to', 'screenshot', 'extent', 'zoom', 'login', 'save_webmap', 'get_basemap', 'list_basemaps'])

// shortcut: the log only grows (a removed layer stays as add + remove); compact it if replays get slow.
// A new epoch on /clear: a page that reconnects with an id from the old log starts over.
const instance = randomUUID()
let epoch = instance.slice(0, 8)
let log = []
let nextId = 1
let stateId = 0

// Each connection tracks its login and the retained changes it still needs to confirm.
const tabs = new Map()
let nextTab = 1
// The last successful login's args (token included): memory only, replayed to each new page.
let lastLogin
const pending = new Map()
// Ids of pending commands a page already got in its replay: that page may show them, even after it disconnects.
const replayed = new Set()
let state = { layers: [] }
// Logged commands that no page has confirmed yet. One that timed out stays in the log until every open page failed it.
const unconfirmed = new Set()
// Commands whose effect a later one ended: an add_layer whose layer was removed, a set_basemap before another one.
// A page needs no confirmation of them (their file or URL may be gone).
const superseded = new Set()

function dropFromLog(entry) {
  log = log.filter(e => e !== entry)
  unconfirmed.delete(entry.id)
  for (const tab of tabs.values()) {
    tab.missing.delete(entry.id)
    tab.failed.delete(entry.id)
  }
  forget(entry.args.path)
}

// A command can fail after its timeout. Once every open page failed it and none ever applied it, it is not on the map.
// Called with the ids a page just failed, never when a page closes: that page may have applied it and come back.
function dropFailed(ids) {
  for (const id of ids) {
    if (!unconfirmed.has(id) || pending.has(id) || ![...tabs.values()].every(tab => tab.failed.has(id))) continue
    dropFromLog(log.find(entry => entry.id === id))
  }
}

// Replay by the layer's real id: a title can name another layer once this one is gone.
function recordResult(entry, result) {
  if (entry?.op === 'set_basemap') return supersede(log.filter(e => e.op === 'set_basemap' && e.id < entry.id))
  if (!['remove_layer', 'update_layer', 'reorder_layer'].includes(entry?.op)) return
  const isLogId = id => /^L\d+(-\d+)?$/.test(id)
  const layerId = result?.removed ?? result?.layerId
  if (!isLogId(layerId)) return
  entry.args.id = layerId
  // A replay sorts by the whole order: an index means another place when a layer is absent.
  if (entry.op === 'reorder_layer' && result.order?.every(isLogId)) entry.args.order = result.order
  if (entry.op !== 'remove_layer') return
  const addId = Number(layerId.slice(1))
  // shortcut: with a layer that run_js added (no log id), a reorder has only its index, so the add still needs
  // confirmation; give such layers log ids if that blocks saves.
  if (log.some(e => e.op === 'reorder_layer' && Number.isInteger(e.args.index) && !e.args.order && e.id > addId && e.id < entry.id)) return
  supersede(log.filter(e => e.op === 'add_layer' && e.id === addId))
}

function supersede(entries) {
  for (const { id } of entries) {
    superseded.add(id)
    for (const tab of tabs.values()) tab.missing.delete(id)
  }
}

// What keeps these pages from saving, by name.
function notApplied(pages) {
  const entries = log.filter(entry => pages.some(tab => tab.missing.has(entry.id)))
  const adds = entries.filter(entry => entry.op === 'add_layer')
  const name = ({ path, url, itemId, type }) => (path ? basename(path) : url?.split('?')[0] ?? itemId ?? type)
  const list = entries.map(entry => (entry.op === 'add_layer' ? `L${entry.id} (${name(entry.args)})` : entry.op)).join(', ')
  return `${list}. Wait for loading to finish or reload the map. ${adds.length
    ? `If the file or URL of a layer is gone, remove the layer: bin/map-command remove L${adds[0].id}`
    : 'If a change can never load again, only clear drops it (and every layer)'}.`
}
// Local files a command asked to show, by key and by path.
const files = new Map()
const fileKeys = new Map()
/** The URL a page reads a registered local file from; throws if it is not a readable file. */
function serve(path) {
  if (typeof path !== 'string' || !statSync(path).isFile()) throw new Error(`${path} is not a file`)
  let key = fileKeys.get(path)
  if (!key) {
    key = randomUUID() // unguessable: a file URL is its only key
    files.set(key, path)
    fileKeys.set(path, key)
  }
  return `/files/${key}/${encodeURIComponent(basename(path))}`
}

// An inline GeoJSON file (in DATA) whose layer is gone: stop serving it and delete it. Other paths are the user's.
function forget(path) {
  if (typeof path !== 'string' || dirname(path) !== DATA) return
  files.delete(fileKeys.get(path))
  fileKeys.delete(path)
  rmSync(path, { force: true })
}

// The log keeps local paths (file URLs change per bridge); a page gets URLs.
function toPage(entry, replay) {
  let { args } = entry
  if (typeof args.path === 'string') {
    const { path, ...rest } = args
    try {
      args = { ...rest, url: serve(path) }
    } catch (err) {
      args = { ...rest, missing: err.message } // the page reports it; a replay goes on without it
    }
  }
  return { id: entry.id, op: entry.op, args, layerId: `L${entry.id}`, ...(replay ? { replay: true } : {}) }
}

// Delivery advances the command cursor. Only confirmation advances its login component.
const sse = (tab, message) => {
  if (message.op === 'login' && message.id != null) tab.pendingLogin = message.id
  if (message.id != null) tab.cursor = message.id
  tab.res.write(`${message.id != null ? `id: ${epoch}:${message.id}:${tab.loginId}\n` : ''}data: ${JSON.stringify(message)}\n\n`)
}

function replayLogin(tab) {
  if (!lastLogin || (tab.pendingLogin ?? tab.loginId) >= lastLogin.id) return false
  sse(tab, { op: 'login', args: lastLogin.args, loginId: lastLogin.id, tab: tab.id, replay: true })
  return true
}

function replayLog(tab, start) {
  for (const entry of log.slice(start)) {
    // A pending run_js may be freezing its page: a new page must not run it too. startOver sends it if it succeeds.
    if (entry.op === 'run_js' && pending.has(entry.id)) {
      tab.skipped.add(entry.id)
      continue
    }
    sse(tab, toPage(entry, true))
    if (pending.has(entry.id)) replayed.add(entry.id)
  }
}

const replayView = tab => state.center && sse(tab, { op: 'go_to', args: { center: state.center, zoom: state.zoom }, replay: true })

// A page that skipped a run_js which then succeeded gets the whole log again: run late, the code could find
// the layers of later commands already there.
function startOver(tab) {
  tab.missing = new Set(log.map(entry => entry.id).filter(id => !superseded.has(id)))
  tab.failed.clear()
  tab.skipped.clear()
  // Id 0: if the connection drops during this replay, the page reconnects at the start of the log.
  sse(tab, { op: 'reset', id: 0, stateId, replay: true })
  replayLog(tab, 0)
  replayView(tab)
  syncPage(tab)
}

// After the queue drains, a reconnecting page confirms the login it actually applied.
function syncPage(tab) {
  tab.res.write(`event: sync\ndata: ${JSON.stringify({ tab: tab.id, stateId, upTo: tab.cursor })}\n\n`)
}

const body = async req => {
  const raw = await text(req)
  return raw ? JSON.parse(raw) : {}
}

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

const snapshot = () => ({ ...state, isConnected: tabs.size > 0 })

// Set once the port is bound (PORT 0 picks one).
let HOST = `127.0.0.1:${PORT}`
// The bridge key: the Host/Origin guard stops web pages, not other local programs, and /events carries the login
// token while /cmd runs code. Over TCP every route but the page's files, /api/start, /api/info and /files/<uuid>
// (a random name learned only through a keyed route) needs it, as ?k= (the page URL carries it) or x-map-pane-token.
// MAP_PANE_TOKEN sets it; otherwise it is random. The Unix socket needs none: only its owner can connect (mode 0600).
const KEY = Buffer.from(process.env.MAP_PANE_TOKEN || randomBytes(16).toString('hex'))
const isKey = value => {
  const given = Buffer.from(String(value ?? ''))
  return given.length === KEY.length && timingSafeEqual(given, KEY)
}
const OPEN = new Set(['/api/start', '/api/info'])
// Links that open the page once, for the launcher: a browser's command line shows its URL to other accounts.
const links = new Map()
const LINK_MS = 60000
const pageUrl = () => `http://${HOST}/?k=${encodeURIComponent(KEY.toString())}`
// Windows: a random name that nobody can create first. The pipe's default access list is what keeps other users from writing.
const SOCKET = commandSocket(process.pid, IS_WINDOWS ? randomBytes(12).toString('hex') : undefined)
// Advertised (SOCKET line, /api/info) only once the socket listens: the CLI has no other way in.
let socketReady = false

// Inline GeoJSON becomes a file in the data folder, so the log stays small and holds a path like any other.
// A GeoPackage (URL or local path) becomes a graphics command with its tables decoded here.
async function prepare(cmd) {
  const args = { ...(cmd.args ?? {}) }
  if (cmd.op === 'geopackage') {
    const { loadGeoPackage, readGeoPackageIsolated } = await import('../cli/geopackage.mjs')
    const source = args.path ?? args.url
    if (typeof source !== 'string' || !source) throw new Error('geopackage needs url or path')
    // shortcut: the decoded tables go into the log as inline data; store them as files if logs get large.
    const layers = args.path ? await readGeoPackageIsolated(args.path, args.table) : await loadGeoPackage(args.url, args.table)
    return { op: 'graphics', args: { layers } }
  }
  // graphics keeps its GeoJSON inline: the page decodes it into client-side layers.
  if (args.data !== undefined && cmd.op !== 'graphics') {
    if (cmd.op !== 'add_layer' || args.type !== 'geojson') throw new Error('data is for add_layer with type "geojson", or graphics, only')
    const path = join(DATA, `layer-${randomUUID()}.geojson`)
    writeFileSync(path, typeof args.data === 'string' ? args.data : JSON.stringify(args.data))
    delete args.data
    args.path = path
  }
  if (args.path !== undefined) serve(args.path) // refuse a bad path now, not on the page
  return { op: cmd.op, args }
}

const noPage = res => json(res, 503, {
  ok: false, noPage: true,
  error: `No map page is open. Run bin/map-pane --split, or open ${pageUrl()}`,
  state: snapshot(),
})

const handler = async (req, res) => {
  try {
    // A Unix socket request has no remote address: its caller is the socket's owner.
    const isSocket = !req.socket.remoteAddress
    // Any web page can reach 127.0.0.1: refuse a foreign Host (DNS rebinding) or Origin (cross-site POST).
    const url = new URL(`http://bridge${req.url}`) // a path, never another host (`//evil/x`)
    const route = url.pathname
    const file = route.slice(1) || 'index.html'
    const isPageFile = req.method === 'GET' && Object.hasOwn(PAGE, file)
    // An <img> or <iframe> on another site sends no Origin; browsers mark it with Sec-Fetch-Site (absent from the
    // curl and old browsers). The page files stay open to it: a link to the map on a web page must work.
    const site = req.headers['sec-fetch-site']
    const isForeign = (req.headers.origin && req.headers.origin !== `http://${HOST}`) || (site && site !== 'same-origin' && site !== 'none' && !isPageFile)
    if (!isSocket && (req.headers.host !== HOST || isForeign)) {
      return json(res, 403, { ok: false, error: `only http://${HOST}/ may call the bridge` })
    }
    if (!isSocket && !isPageFile && !OPEN.has(route) && !route.startsWith('/files/') && !route.startsWith('/open/') && !isKey(url.searchParams.get('k') ?? req.headers['x-map-pane-token'])) {
      return json(res, 403, {
        ok: false,
        error: `wrong bridge token (?k= or x-map-pane-token) for the map bridge at http://${HOST}/; open the page URL it printed`,
      })
    }
    if (isPageFile) {
      res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' })
      return res.end(PAGE[file])
    }
    if (req.method === 'GET' && route.startsWith('/open/')) {
      // Another account that read the link from the browser's command line must not use it.
      if (!(await isOwnConnection(req.socket.remotePort, req.socket.localPort))) {
        return json(res, 403, { ok: false, error: 'this link is for another user, or the owner of the connection is unknown; bin/map-command --info prints the page URL' })
      }
      const id = route.slice('/open/'.length)
      const expires = links.get(id)
      links.delete(id)
      if (!(expires > Date.now())) return json(res, 403, { ok: false, error: 'this link was used or has expired; run bin/map-pane --browser again' })
      return res.writeHead(302, { location: `/?k=${encodeURIComponent(KEY.toString())}`, 'cache-control': 'no-store' }).end()
    }
    if (req.method === 'POST' && route === '/link') {
      if (!isSocket) return json(res, 403, { ok: false, error: 'link needs the command socket' })
      for (const [id, expires] of links) if (expires <= Date.now()) links.delete(id)
      const id = randomBytes(16).toString('hex')
      links.set(id, Date.now() + LINK_MS)
      return json(res, 200, { ok: true, url: `http://${HOST}/open/${id}` })
    }
    if (req.method === 'GET' && route === '/api/start') return json(res, 200, START)
    // bin/map-pane asks a running bridge where its page is. TCP callers do not learn the socket.
    if (req.method === 'GET' && route === '/api/info') return json(res, 200, { url: `http://${HOST}/`, pid: process.pid, socket: isSocket && socketReady ? SOCKET : null, ...(isSocket && { page: pageUrl(), instance }) })
    if (req.method === 'GET' && route === '/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(`: connected\n\nevent: version\ndata: ${PAGE_VERSION}\n\n`)
      // A page that reconnects to this log gets only what it missed; any other page starts over.
      const [lastEpoch, cursor, lastLoginId] = String(req.headers['last-event-id'] ?? '').split(':')
      const lastN = Number(cursor)
      const isKnown = lastEpoch === epoch && Number.isSafeInteger(lastN) && lastN >= 0 && lastN < nextId
      const tab = { id: nextTab++, res, cursor: isKnown ? lastN : 0, loginId: 0, missing: new Set(log.map(entry => entry.id).filter(id => !superseded.has(id))), failed: new Set(), skipped: new Set() }
      if (!isKnown) sse(tab, { op: 'reset' })
      // Before the log: a logged basemap style or portal layer needs the token to replay.
      const loginId = Number(lastLoginId)
      if (isKnown && Number.isSafeInteger(loginId) && loginId > 0 && loginId < nextId) tab.loginId = loginId
      replayLogin(tab)
      // Ids increase in delivery order, with gaps for read-only and failed commands.
      let start = 0
      let end = isKnown ? log.length : 0
      while (start < end) {
        const mid = Math.floor((start + end) / 2)
        if (log[mid].id <= lastN) start = mid + 1
        else end = mid
      }
      replayLog(tab, start)
      if (!isKnown) replayView(tab)
      tabs.set(tab.id, tab)
      syncPage(tab)
      req.on('close', () => {
        tabs.delete(tab.id)
        for (const { recheck } of [...pending.values()]) recheck()
      })
      return
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && route.startsWith('/files/')) {
      // Parquet readers send HEAD for the size, then Range GETs for the footer and row groups.
      const path = files.get(route.split('/')[2])
      // A user's file can be deleted after it was registered: no error with its local path.
      const size = path && statSync(path, { throwIfNoEntry: false })?.size
      if (size === undefined) return json(res, 404, { ok: false, error: 'not found' })
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
      let range
      if (m && (m[1] || m[2])) {
        const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]))
        const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
        if (start > end) return res.writeHead(416, { 'content-range': `bytes */${size}` }).end()
        res.writeHead(206, { 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1, 'accept-ranges': 'bytes' })
        range = { start, end }
      } else {
        res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' })
      }
      if (req.method === 'HEAD') return res.end()
      // pipeline closes the file if the page cancels its request.
      return pipeline(createReadStream(path, range), res, () => {})
    }
    if (req.method === 'GET' && route === '/state') return json(res, 200, snapshot())
    if (req.method === 'POST' && route === '/state') {
      const report = await body(req)
      if (report.state && Number.isSafeInteger(report.stateId) && report.stateId >= stateId && report.stateId < nextId) {
        stateId = report.stateId
        state = report.state
      }
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && route === '/ack') {
      const ack = await body(req)
      const tab = tabs.get(ack.tab)
      const failed = []
      if (tab) {
        const isSync = ack.id == null && ack.ok && Array.isArray(ack.applied)
        for (const id of isSync ? ack.applied : ack.ok && ack.id != null ? [ack.id] : []) {
          tab.missing.delete(id)
          tab.failed.delete(id)
          unconfirmed.delete(id)
        }
        // A sync answers for everything sent before it: what the page did not apply, it failed.
        if (isSync) failed.push(...[...tab.missing].filter(id => id <= ack.upTo))
        if (!ack.ok && tab.missing.has(ack.id)) failed.push(ack.id)
        for (const id of failed) tab.failed.add(id)
        if (ack.ok && ack.id != null) recordResult(log.find(entry => entry.id === ack.id), ack.result)
      }
      if (ack.ok && ack.state && pending.get(ack.id)?.op !== 'save_webmap' && Number.isSafeInteger(ack.id) && ack.id > stateId && ack.id < nextId) {
        stateId = ack.id
        state = ack.state
      }
      if (tab && ack.loginId) {
        const replay = ack.id == null && ack.loginId === lastLogin?.id && !tab.pendingLogin
        if (replay || tab.pendingLogin === ack.loginId) {
          tab.pendingLogin = undefined
          if (ack.ok) {
            tab.confirmedLogin = ack.loginId
            if (tab.loginId !== ack.loginId) {
              tab.loginId = ack.loginId
              tab.res.write(`id: ${epoch}:${tab.cursor}:${tab.loginId}\nevent: cursor\ndata: {}\n\n`)
            }
          }
        }
      }
      pending.get(ack.id)?.recheck(ack)
      dropFailed(failed)
      return json(res, 200, { ok: true })
    }
    // Stops the bridge: Windows has no SIGTERM to send, and a pid kill would skip the cleanup. Socket or pipe only.
    if (req.method === 'POST' && route === '/shutdown') {
      if (!isSocket) return json(res, 403, { ok: false, error: 'shutdown needs the command socket' })
      const expected = (await body(req)).instance
      if (expected && expected !== instance) return json(res, 409, { ok: false, error: 'bridge changed before shutdown' })
      res.on('finish', shutdown)
      return json(res, 200, { ok: true })
    }
    if (req.method === 'POST' && route === '/clear') {
      // Inline GeoJSON files belong to the cleared layers; screenshots in the same folder stay.
      for (const entry of log) forget(entry.args.path)
      log = []
      unconfirmed.clear()
      superseded.clear()
      files.clear()
      fileKeys.clear()
      stateId = nextId++
      epoch = randomUUID().slice(0, 8)
      state = { ...state, layers: [] }
      // Sent as a replay: the page posts its state once the reset has run.
      for (const tab of tabs.values()) {
        tab.missing.clear()
        tab.failed.clear()
        tab.skipped.clear()
        tab.cursor = stateId
        sse(tab, { op: 'reset', replay: true, stateId })
      }
      return json(res, 200, { ok: true, state: snapshot() })
    }
    if (req.method === 'POST' && route === '/cmd') {
      const cmd = await body(req)
      if (typeof cmd.op !== 'string') return json(res, 400, { ok: false, error: 'op missing' })
      if (!tabs.size) return noPage(res)
      const startedIn = epoch
      let entry
      try {
        entry = await prepare(cmd)
      } catch (err) {
        return json(res, 400, { ok: false, error: err.message, state: snapshot() })
      }
      if (epoch !== startedIn) {
        forget(entry.args.path)
        return json(res, 422, { ok: false, error: 'Map cleared during preparation', state: snapshot() })
      }
      if (!tabs.size) {
        forget(entry.args.path)
        return noPage(res)
      }
      // Preparation can finish out of order: replay ids must follow delivery order.
      entry.id = nextId++
      // run_js code that only reads the map says so (readOnly): it is not replayed on later pages.
      const isLogged = !UNLOGGED_OPS.has(entry.op) && !(entry.op === 'run_js' && entry.args.readOnly === true)
      // Logged before it is sent, so a page that connects meanwhile gets it in its replay.
      if (isLogged) {
        log.push(entry)
        unconfirmed.add(entry.id)
        for (const tab of tabs.values()) tab.missing.add(entry.id)
      }
      // Saving writes to the portal: never run it on a second page, even if the first fails.
      let targets = [...tabs.values()]
      if (entry.op === 'save_webmap') {
        if (!lastLogin) return json(res, 422, { ok: false, error: 'save-webmap needs a sign-in. Run bin/map-command login first' })
        const signedIn = targets.filter(tab => tab.confirmedLogin === lastLogin.id && !tab.pendingLogin)
        if (!signedIn.length) return json(res, 422, { ok: false, error: 'No page has confirmed the current sign-in. Wait for login or sign in again.' })
        const target = signedIn.find(tab => tab.missing.size === 0)
        if (!target) return json(res, 422, { ok: false, error: `No signed-in page has applied all map changes: ${notApplied(signedIn)}` })
        targets = [target]
      }
      const timeout = TIMEOUT_MS[entry.op] ?? DEFAULT_TIMEOUT_MS
      // The first page that succeeds answers; an error answers only when every page failed.
      let ack = await new Promise(resolve => {
        const failed = new Set()
        let firstError
        const settle = value => {
          clearTimeout(timer)
          pending.delete(entry.id)
          resolve(value)
        }
        // Called with a page's answer, or with none when a page closes: a closed page never answers,
        // so the pages still connected decide.
        const recheck = answer => {
          if (answer?.ok) return settle(answer)
          if (answer) {
            firstError ??= answer
            failed.add(answer.tab)
          }
          // A page that connected later applied a logged command through its replay, which is never answered:
          // it keeps the command open until the timeout, so the log keeps what that page shows.
          const live = isLogged && entry.op !== 'run_js' ? [...tabs.values()] : targets.filter(tab => tabs.has(tab.id))
          if (live.length === 0) settle(firstError ?? { ok: false, error: 'every target map page closed before it answered' })
          else if (firstError && live.every(tab => failed.has(tab.id))) settle(firstError)
        }
        pending.set(entry.id, { op: entry.op, recheck })
        const timer = setTimeout(
          // Timed out: a page may still finish it, so it stays in the log even when another page failed.
          () => settle({
            ok: false,
            timedOut: true,
            error: firstError
              ? `${firstError.error}; another map page did not answer in ${timeout} ms and may still finish it, so read the map (extent) before retrying`
              : entry.op === 'run_js'
                ? `the map page did not answer in ${timeout} ms: the code blocks the page (a loop that never ends?). It is not saved; reload the map page`
                : `the map did not answer in ${timeout} ms; it may still finish, so read the map (extent) before retrying${tabs.size < 6 ? '' : `. ${tabs.size} map pages are open, and a browser allows 6 connections to the map: close some map tabs`}`,
          }),
          timeout,
        )
        // The bridge's own deadline (same clock as the page): run_js must not start or finish after it.
        const message = { ...toPage(entry, false), expiresAt: Date.now() + timeout }
        if (isLogged) message.logged = true
        if (entry.op === 'save_webmap') message.loginId = lastLogin.id
        for (const tab of targets) sse(tab, { ...message, tab: tab.id })
      })
      // A timed-out command may still finish on a page, and a replayed one may be on a page already:
      // keep both, so later pages replay the same map.
      // Not run_js: its page has its own deadline, so no answer means the code froze the page (a loop that
      // never ends). Kept, it would freeze every page that opens later.
      const wasReplayed = replayed.delete(entry.id)
      // Remove a layer that no page could load (its file or URL is gone): no page has it, so only the log does.
      const unloaded = entry.op === 'remove_layer' && !ack.ok && !ack.timedOut && tabs.size > 0 &&
        log.find(e => e.op === 'add_layer' && `L${e.id}` === entry.args.id && [...tabs.values()].every(tab => tab.missing.has(e.id)))
      const keep = ack.ok || (ack.timedOut ? entry.op !== 'run_js' : wasReplayed && !unloaded)
      if (unloaded) {
        dropFromLog(unloaded)
        ack = { ok: true, result: { removed: entry.args.id } }
      }
      if (isLogged && !keep) dropFromLog(entry)
      if (ack.ok && log.includes(entry)) for (const tab of tabs.values()) if (tab.skipped.has(entry.id)) startOver(tab)
      // Kept in memory only (never in the log or on disk), so a page that opens later is signed in too.
      if (ack.ok && entry.op === 'login' && (!lastLogin || entry.id > lastLogin.id)) {
        lastLogin = entry
        for (const tab of tabs.values()) if (replayLogin(tab)) syncPage(tab)
      }
      let { result } = ack
      if (ack.ok && cmd.op === 'screenshot' && typeof result?.dataUrl === 'string') {
        const path = join(DATA, `map-${randomUUID()}.png`)
        writeFileSync(path, Buffer.from(result.dataUrl.split(',')[1] ?? '', 'base64'))
        result = { path, width: result.width, height: result.height }
      }
      return json(res, ack.ok ? 200 : 422, { ok: ack.ok, error: ack.error, ...(ack.timedOut ? { timedOut: true } : {}), result, state: snapshot() })
    }
    json(res, 404, { ok: false, error: 'not found' })
  } catch (err) {
    json(res, 400, { ok: false, error: String(err?.message ?? err) })
  }
}
const server = createServer(handler)

// The CLI's door: same handler, owner-only socket, removed on exit.
const commands = createServer(handler)
commands.on('error', err => console.error(`command socket: ${err.message}`))
// Listens after the TCP port, so `bridge:` and `page:` stay the first stdout lines (the launcher and tests read them).
function listenSocket() {
  try {
    socketDir()
  } catch (err) {
    return console.error(`command socket: ${err.message}`)
  }
  if (!IS_WINDOWS) rmSync(SOCKET, { force: true }) // left by a killed bridge with the same pid
  commands.listen(SOCKET, () => {
    // Windows clients discover the named pipe through its registry file.
    if (IS_WINDOWS) registerPipe(process.pid, SOCKET)
    else chmodSync(SOCKET, 0o600)
    socketReady = true
    console.log(`SOCKET ${SOCKET}`)
  })
  if (IS_WINDOWS) process.on('exit', () => unregisterPipe(process.pid))
  else process.on('exit', () => rmSync(SOCKET, { force: true }))
}

server.on('error', err => {
  const why = err.code === 'EADDRINUSE' ? `port ${PORT} is held by another program` : err.message
  // Exit after the write: a pipe write is asynchronous on macOS.
  rmSync(DATA, { recursive: true, force: true })
  process.stdout.write(`BRIDGE down ${why}\n`, () => process.exit(1))
})
if (START) server.listen(PORT, '127.0.0.1', () => {
  HOST = `127.0.0.1:${server.address().port}`
  console.log(`bridge: http://${HOST}/`)
  console.log(`page: ${pageUrl()}`)
  listenSocket()
})
function shutdown() {
  rmSync(DATA, { recursive: true, force: true })
  process.exit(0)
}
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, shutdown)
// Keep SSE connections alive through proxies and idle timeouts.
setInterval(() => tabs.forEach(tab => tab.res.write(': ping\n\n')), 20000)
