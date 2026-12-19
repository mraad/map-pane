import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { request } from "../cli/command.mjs";
import { chromePath, gpuFlags, IS_WINDOWS, keychainFlags, openerFor, ownerId, windowsPipe, isOwnConnection } from "../cli/platform.mjs";

const run = promisify(execFile);

// Stops every bridge that registered under tmp (command-<pid>.sock, or command-<pid>.pipe on Windows), then deletes tmp.
// A test that fails halfway skips its own --close; without this its bridge outlives the deleted folder.
// Only for tests whose folder holds real bridges: some tests plant command-1.* files that name pid 1.
function cleanUp(tmp) {
  const dir = join(tmp, `map-pane-${ownerId()}`);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    const pid = /^command-(\d+)\.(sock|pipe)$/.exec(name)?.[1];
    if (pid) try { process.kill(Number(pid)); } catch {} // already gone
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
const LAUNCH = join(import.meta.dirname, "../cli/launch.mjs");
const COMMAND = join(import.meta.dirname, "../cli/command.mjs");

test("chromePath: CHROME wins, Windows looks in Program Files, Local AppData, then Edge", () => {
  assert.equal(chromePath({ CHROME: "C:\\x\\chrome.exe" }, "win32", () => false), "C:\\x\\chrome.exe");
  const env = { PROGRAMFILES: "C:\\Program Files", "PROGRAMFILES(X86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\j\\AppData\\Local" };
  const edge = join("C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe");
  assert.equal(chromePath(env, "win32", (p) => p === edge), edge);
  const user = join(env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe");
  assert.equal(chromePath(env, "win32", (p) => p === user || p === edge), user);
  // Nothing installed: the first candidate, so the error names a real path.
  assert.equal(chromePath(env, "win32", () => false), join(env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"));
  assert.equal(chromePath({}, "darwin", () => false), "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  assert.equal(chromePath({}, "linux", (p) => p === "/usr/bin/chromium"), "/usr/bin/chromium");
});

test("platform flags and openers", () => {
  assert.deepEqual(gpuFlags("darwin"), ["--use-angle=metal", "--enable-gpu"]);
  assert.deepEqual(gpuFlags("win32"), []);
  assert.deepEqual(gpuFlags("linux"), ["--enable-unsafe-swiftshader"]);
  assert.deepEqual(keychainFlags("darwin"), ["--use-mock-keychain"]);
  assert.deepEqual(keychainFlags("win32"), []);
  // A URL with & stays one argument: no shell is involved.
  const url = "https://x.test/a?b=1&c=2";
  assert.deepEqual(openerFor(url, "darwin"), ["open", [url]]);
  assert.deepEqual(openerFor(url, "win32"), ["rundll32", ["url.dll,FileProtocolHandler", url]]);
  assert.deepEqual(openerFor(url, "linux"), ["xdg-open", [url]]);
});

test("windowsPipe and ownerId make safe names", () => {
  assert.equal(windowsPipe(42, "abc123"), "\\\\.\\pipe\\map-pane-abc123-42");
  assert.match(ownerId(), /^[\w.-]+$/);
});

const launchEnv = (tmp, socket = "") => ({
  ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp, MAP_PANE_SOCKET: socket, MAP_PANE_TOKEN: "", MAP_PANE_OPEN: "0",
});

test("isOwnConnection tells this user's connection from another's", { skip: IS_WINDOWS && "not checked on Windows" }, async (t) => {
  const server = net.createServer(() => {}).listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = net.connect(server.address().port, "127.0.0.1");
  t.after(() => { client.destroy(); server.close(); });
  await once(client, "connect");
  const ports = [client.localPort, server.address().port];
  assert.equal(await isOwnConnection(...ports), true);
  assert.equal(await isOwnConnection(...ports, process.getuid() + 1), false);
  assert.equal(await isOwnConnection(1, ports[1]), false);
});

test("launch.mjs --browser starts one detached bridge, reuses it, and --close stops it", { timeout: 60000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const env = launchEnv(tmp);
  const launch = (flag) => run(process.execPath, [LAUNCH, flag], { env });
  const state = join(tmp, `map-pane-${ownerId()}`, "browser.json");
  t.after(() => cleanUp(tmp));

  const first = JSON.parse((await launch("--browser")).stdout);
  assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/\?k=[0-9a-f]{32}$/, "the page URL carries the bridge key");
  const { pid, socket } = JSON.parse(readFileSync(state, "utf8"));
  assert.ok(socket, "the bridge reported its command socket");
  process.kill(pid, 0); // the bridge outlives the launcher
  assert.equal(JSON.parse((await launch("--browser")).stdout).url, first.url);
  assert.equal(JSON.parse(readFileSync(state, "utf8")).pid, pid, "a second --browser reuses the bridge");

  // The CLI finds the bridge on its own (socket on macOS and Linux, registered pipe on Windows).
  const info = JSON.parse((await run(process.execPath, [COMMAND, "--info"], { env })).stdout);
  assert.equal(info.page, first.url);
  await assert.rejects(run(process.execPath, [COMMAND, "extent"], { env }), (e) => e.code === 1 && /No map page is open/.test(e.stderr));

  const saved = JSON.parse(readFileSync(state, "utf8"));
  for (const stale of [{ url: "http://127.0.0.1:1/" }, { pid: 1 }, { instance: "old" }]) {
    writeFileSync(state, JSON.stringify({ ...saved, ...stale }));
    await assert.rejects(launch("--close"), /belongs to another bridge/);
    assert.equal((await request(socket, "/api/info")).pid, pid);
  }
  writeFileSync(state, JSON.stringify(saved));
  assert.equal(JSON.parse((await launch("--close")).stdout).closed, new URL("/", first.url).href);
  // Gone means its socket or pipe no longer answers (a zombie can still pass kill -0 in a container).
  await assert.rejects(request(socket, "/api/info"));
  assert.ok(!existsSync(state));
  await assert.rejects(launch("--close"), (e) => e.code === 1 && /no map was opened with --browser/.test(e.stderr));

  // A record another user plants in the shared temp folder is never read, so its log path is never deleted.
  const canary = join(tmp, "canary.txt");
  writeFileSync(canary, "keep");
  writeFileSync(join(tmp, `map-pane-browser-${ownerId()}`), JSON.stringify({ pid: 1, url: "http://127.0.0.1:9/", log: canary, socket: null }));
  await assert.rejects(launch("--close"), (e) => e.code === 1 && /no map was opened with --browser/.test(e.stderr));
  assert.ok(existsSync(canary), "the planted log path survives");
});

test("parallel --browser calls start one bridge, and --close leaves none", { timeout: 60000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const env = launchEnv(tmp);
  const infoOf = (url) => fetch(new URL("/api/info", url)).then((r) => r.json());
  let urls = [];
  t.after(() => cleanUp(tmp));
  const opened = await Promise.all(Array.from({ length: 4 }, () => run(process.execPath, [LAUNCH, "--browser"], { env })));
  urls = [...new Set(opened.map(({ stdout }) => JSON.parse(stdout).url))];
  assert.equal(urls.length, 1, "one bridge");
  for (const { stderr } of opened) assert.equal(stderr, "");
  // --close waits while another launcher holds the lock.
  const lock = new DatabaseSync(join(tmp, `map-pane-${ownerId()}`, "launch.lock"));
  lock.exec("BEGIN EXCLUSIVE");
  const closing = run(process.execPath, [LAUNCH, "--close"], { env });
  await sleep(1000);
  const waited = await infoOf(urls[0]).catch(() => null);
  lock.close();
  await closing;
  assert.ok(waited, "the bridge ran until the lock was free");
  await assert.rejects(infoOf(urls[0]));
});

// A live socket that drops each connection unanswered, as an exiting bridge does.
const droppingServer = () => net.createServer((connection) => connection.once("data", () => connection.destroy()));

test("a silent bridge makes discovery fail promptly without starting a second bridge", { timeout: 15000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const socket = IS_WINDOWS ? windowsPipe(process.pid, "silent") : join(tmp, "silent.sock");
  const server = net.createServer((connection) => connection.resume()).listen(socket);
  t.after(() => {
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  await once(server, "listening");
  const env = launchEnv(tmp, socket);
  await assert.rejects(run(process.execPath, [LAUNCH, "--browser"], { env, timeout: 10000 }), {
    code: 1,
    stderr: new RegExp(`could not check for a running bridge at ${RegExp.escape(socket)}:.*timeout`, "i"),
  });
  const dir = join(tmp, `map-pane-${ownerId()}`);
  assert.ok(!existsSync(dir) || !readdirSync(dir).some((name) => name.startsWith("bridge-")));
  assert.ok(!existsSync(join(dir, "browser.json")));
});

test("a dropped or missing pinned socket never starts another bridge", { timeout: 30000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const socket = IS_WINDOWS ? windowsPipe(process.pid, "reset") : join(tmp, "reset.sock");
  const server = droppingServer().listen(socket);
  t.after(async () => {
    server.close();
    cleanUp(tmp);
  });
  await once(server, "listening");
  for (const target of [socket, socket + "-gone"]) {
    await assert.rejects(run(process.execPath, [LAUNCH, "--browser"], { env: launchEnv(tmp, target) }),
      (e) => e.stderr.includes(target) && e.stderr.includes("Unset MAP_PANE_SOCKET"));
  }
  assert.ok(!existsSync(join(tmp, `map-pane-${ownerId()}`, "browser.json")));
});

test("--info skips a newer socket that drops the connection and finds the older bridge", { skip: IS_WINDOWS && "Unix sockets", timeout: 15000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const dir = join(tmp, `map-pane-${ownerId()}`);
  mkdirSync(dir, { mode: 0o700 });
  const older = http.createServer((req, res) => res.end(JSON.stringify({ url: "older", pid: 1 }))).listen(join(dir, "command-1.sock"));
  await once(older, "listening");
  await sleep(50); // newest first goes by mtime
  const newer = droppingServer().listen(join(dir, "command-2.sock"));
  await once(newer, "listening");
  t.after(() => {
    older.close();
    newer.close();
    rmSync(tmp, { recursive: true, force: true });
  });
  const env = launchEnv(tmp);
  assert.equal(JSON.parse((await run(process.execPath, [COMMAND, "--info"], { env })).stdout).url, "older");
});

test("parallel panes and --browser calls share one bridge", { timeout: 60000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const env = launchEnv(tmp);
  // Preloaded into the pane: no Chrome and no terminal. It writes its URL to a file and ends when the file is gone.
  const preload = join(tmp, "fake-pane.mjs");
  writeFileSync(preload, `import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
if (process.argv[1]?.endsWith("pane.mjs")) {
  const file = ${JSON.stringify(join(tmp, "pane-"))} + process.pid;
  if (process.argv.length > 2) throw new Error("the URL and its key are on the command line");
  writeFileSync(file, process.env.MAP_PANE_URL);
  while (existsSync(file)) await sleep(50);
  process.exit(0);
}`);
  env.NODE_OPTIONS = `--import=${pathToFileURL(preload)}`;
  const infoOf = (url) => fetch(new URL("/api/info", url)).then((r) => r.json());
  const paneFiles = () => readdirSync(tmp).filter((name) => /^pane-\d+$/.test(name)).map((name) => join(tmp, name));
  const paneUrls = () => paneFiles().map((path) => readFileSync(path, "utf8").replace("&embedded=1", "")).filter(Boolean);
  const endPanes = () => paneFiles().forEach((path) => rmSync(path, { force: true }));
  const launched = [];
  const start = (...args) => {
    const launcher = run(process.execPath, [LAUNCH, ...args], { env });
    launched.push(launcher);
    return launcher;
  };
  t.after(async () => {
    // Each pane stops the bridge it started; --close stops the one of --browser. A pane may still be starting: end it when it shows up.
    const ending = setInterval(endPanes, 100);
    await Promise.allSettled(launched);
    clearInterval(ending);
    cleanUp(tmp);
  });

  const panes = Array.from({ length: 3 }, () => start());
  await t.waitFor(() => assert.equal(paneUrls().length, 3), { timeout: 20000 });
  let urls = paneUrls();
  assert.equal(new Set(urls).size, 1, "one bridge for all panes");
  endPanes();
  await Promise.all(panes);
  await assert.rejects(infoOf(urls[0]), "the pane that started the bridge stopped it");
  assert.deepEqual(readdirSync(join(tmp, `map-pane-${ownerId()}`)).filter((name) => name.startsWith("bridge-")), [], "no log left");

  const mixed = [start(), start("--browser"), start(), start("--browser")];
  const opened = await Promise.all([mixed[1], mixed[3]]);
  await t.waitFor(() => assert.equal(paneUrls().length, 2), { timeout: 20000 });
  urls = [...opened.map(({ stdout }) => JSON.parse(stdout).url), ...paneUrls()];
  assert.equal(new Set(urls).size, 1, "one bridge for panes and browsers");
  endPanes();
  await Promise.all(mixed);
  await start("--close").catch(() => {}); // when --browser started it; else its pane stopped it
  await assert.rejects(infoOf(urls[0]));
});

test("the bridge refuses /shutdown and hides its socket over TCP", { timeout: 30000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const env = launchEnv(tmp);
  const { url } = JSON.parse((await run(process.execPath, [LAUNCH, "--browser"], { env })).stdout);
  t.after(() => cleanUp(tmp));
  // Even with the bridge key: shutdown is for the socket only.
  const response = await fetch(new URL(`/shutdown${new URL(url).search}`, url), { method: "POST", body: "{}" });
  assert.equal(response.status, 403);
  assert.match((await response.json()).error, /shutdown needs the command socket/);
  assert.equal((await fetch(new URL(`/link${new URL(url).search}`, url), { method: "POST", body: "{}" })).status, 403);
  const tcp = await fetch(new URL("/api/info", url));
  assert.equal(tcp.status, 200, "the bridge still runs");
  assert.equal((await tcp.json()).socket, null, "TCP callers do not learn the socket");
  assert.ok(JSON.parse((await run(process.execPath, [COMMAND, "--info"], { env })).stdout).socket, "socket callers do");
});

test("--browser fails and leaves no bridge when the bridge has no command socket", { timeout: 60000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  t.after(() => cleanUp(tmp));
  const env = launchEnv(tmp);
  // Preloaded into the bridge: listening on a socket or pipe fails; the TCP port works.
  const preload = join(tmp, "no-socket.mjs");
  writeFileSync(preload, `import net from "node:net";
const listen = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  if (typeof args[0] !== "string") return listen.apply(this, args);
  process.nextTick(() => this.emit("error", new Error("no sockets here")));
  return this;
};`);
  env.NODE_OPTIONS = `--import=${pathToFileURL(preload)}`;
  const error = await run(process.execPath, [LAUNCH, "--browser"], { env }).then(() => assert.fail("--browser succeeded"), (e) => e);
  assert.match(error.stderr, /the bridge has no command socket/);
  const url = /^bridge: (\S+)/m.exec(error.stderr)[1];
  await assert.rejects(fetch(url), "the bridge is stopped");
  assert.ok(!existsSync(join(tmp, `map-pane-${ownerId()}`, "browser.json")), "nothing recorded");
});

test("the launcher drops a registry file only when its pipe is gone", { timeout: 60000, skip: !IS_WINDOWS && "Windows only" }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "map-launch-test-"));
  const env = launchEnv(tmp);
  // A live pipe that drops each connection: an error, but not a bridge that is gone.
  const live = windowsPipe(1, `test-${process.pid}`);
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((ok) => server.listen(live, ok));
  t.after(async () => {
    server.close();
    await run(process.execPath, [LAUNCH, "--close"], { env }).catch(() => {});
    rmSync(tmp, { recursive: true, force: true });
  });
  const dir = join(tmp, `map-pane-${ownerId()}`);
  mkdirSync(dir);
  const file = join(dir, "command-1.pipe");
  writeFileSync(file, live);
  await run(process.execPath, [LAUNCH, "--browser"], { env });
  assert.ok(existsSync(file), "kept: the pipe answered with an error");
  await run(process.execPath, [LAUNCH, "--close"], { env });
  writeFileSync(file, windowsPipe(1, "gone"));
  await run(process.execPath, [LAUNCH, "--browser"], { env });
  assert.ok(!existsSync(file), "dropped: no such pipe");
});
