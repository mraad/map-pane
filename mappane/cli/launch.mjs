#!/usr/bin/env node
// The launcher in Node: it finds or starts the bridge. bin/map-pane adds what needs macOS (--split, closing tabs)
// and hands the rest over; on Windows, where its tools (osascript, ps) do not run, it hands over everything.
//   launch.mjs --browser   open the map in the default browser; start a detached bridge if none runs
//   launch.mjs --close     stop the bridge that --browser started
//   launch.mjs             show the map in this terminal (Kitty graphics; for example WezTerm)
// --split needs macOS and Ghostty.
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, request, socketDir } from "./command.mjs";
import { IS_WINDOWS, openUrl } from "./platform.mjs";

const SERVER = fileURLToPath(new URL("../web/server.mjs", import.meta.url));
const PANE = fileURLToPath(new URL("../pane/pane.mjs", import.meta.url));
// Bridge started by --browser: {pid, url, log, socket, instance} as JSON. In the owner-only socket folder, not the shared
// /tmp: --close deletes the log it names, so another user must not be able to write this record.
const browserState = () => join(socketDir(), "browser.json");
const START_TIMEOUT_MS = 15_000;
const DISCOVERY_TIMEOUT_MS = 5_000;
// Longer than one launcher can hold the lock: discovery (5 s), a start (17 s) and --close (10 s) are each bounded.
const LOCK_TIMEOUT_MS = 30_000;

/**
 * Run fn while no other launcher of this user does, so "is a bridge running, start one, record it" is one step.
 * The lock is a SQLite exclusive transaction: every platform has it, and the OS drops it when the launcher dies.
 */
async function locked(fn) {
  process.removeAllListeners("warning"); // older Node prints that SQLite is experimental
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(socketDir(), "launch.lock"), { timeout: LOCK_TIMEOUT_MS });
  try {
    try {
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      throw error.errcode === 5 ? new Error("map-pane: another launcher is still at work; try again") : error; // SQLITE_BUSY
    }
    return await fn();
  } finally { db.close(); }
}

/** {url, page, pid, socket, instance} of the running bridge (the one the CLI targets), or undefined. page: the URL with its key. */
const runningBridge = () => connect().info(AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)).catch((error) => {
  if (error.noMap && process.env.MAP_PANE_SOCKET) {
    throw new Error(`map-pane: cannot reach MAP_PANE_SOCKET=${process.env.MAP_PANE_SOCKET}. Unset MAP_PANE_SOCKET or select a running map.`);
  }
  if (error.noMap) return undefined;
  const [at, hint] = error.socket ? [` at ${error.socket}`, "; resume or stop the bridge whose pid the socket names, or delete the socket"] : ["", ""];
  throw new Error(`map-pane: could not check for a running bridge${at}: ${error.message}${hint}`);
});

/**
 * Start a bridge and wait for its `bridge: <url>` and `page: <url with key>` lines, then for its `SOCKET <path>` line (the CLI's door; null if
 * the bridge could not open one). detached: it outlives this launcher and the agent's shell; it must have a socket,
 * because --close has no other way to stop it.
 * stdio goes to a log file, which the launcher reads.
 */
async function startBridge({ detached }) {
  const log = join(socketDir(), `bridge-${process.pid}-${Date.now()}.log`);
  const fd = openSync(log, "w");
  let exited = false;
  const child = spawn(process.execPath, [SERVER, String(process.env.PORT ?? 0)], {
    detached, stdio: ["ignore", fd, fd], windowsHide: true, env: process.env,
  });
  child.on("exit", () => { exited = true; });
  closeSync(fd);
  const fail = (why) => {
    const output = readFileSync(log, "utf8");
    rmSync(log, { force: true });
    if (!exited) child.kill();
    throw new Error(`${why}${output ? `:\n${output.trim()}` : ""}`);
  };
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const output = readFileSync(log, "utf8");
    const url = /^bridge: (\S+)/m.exec(output)?.[1];
    // Printed in the same turn as the bridge line.
    const page = /^page: (\S+)/m.exec(output)?.[1];
    if (url && page) {
      // The socket line follows the URL by a few milliseconds; "command socket:" is its failure line.
      for (let i = 0; i < 20 && !/^(SOCKET |command socket:)/m.test(readFileSync(log, "utf8")); i++) await sleep(100);
      const socket = /^SOCKET (.+)$/m.exec(readFileSync(log, "utf8"))?.[1] ?? null;
      if (detached && !socket) fail("map-pane: the bridge has no command socket");
      if (detached) child.unref();
      return { child, url, page, log, socket };
    }
    if (/^BRIDGE down/m.test(output) || exited) fail("map-pane: bridge failed");
    if (Date.now() > deadline) fail("map-pane: bridge did not start in 15 s");
    await sleep(100);
  }
}

/** Ask a bridge to stop itself over its own socket or pipe; true when it answered. */
const stopBridge = (socket) => request(socket, "/shutdown", {}, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)).then(() => true, () => false);

async function browser() {
  const info = await locked(async () => {
    const running = await runningBridge();
    // A bridge from before 0.6.5 has no key and no page URL.
    if (running) return { url: running.page ?? running.url, socket: running.socket };
    const { child, url, page, log, socket } = await startBridge({ detached: true });
    try {
      const { instance } = await request(socket, "/api/info", undefined, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS));
      writeFileSync(browserState(), JSON.stringify({ pid: child.pid, url, log, socket, instance }));
    } catch (error) {
      if (!(await stopBridge(socket))) child.kill();
      rmSync(log, { force: true });
      throw error;
    }
    return { url: page, socket };
  });
  // A sandbox can block opening a browser; the map still runs at the URL.
  // MAP_PANE_OPEN=0 skips the opener, as it does for login.
  if (process.env.MAP_PANE_OPEN !== "0") {
    // The opener and the browser show the URL on their command lines, where other accounts can read it: open a link
    // that works once, not the URL with the key. A bridge from before 0.6.11 has no such link.
    const link = await request(info.socket, "/link", {}, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)).then((reply) => reply.url, () => info.url);
    if (!(await openUrl(link))) console.error(`map-pane: could not open a browser; open ${info.url} yourself`);
  }
  console.log(JSON.stringify({ url: info.url }));
}

async function close() {
  const state = browserState();
  if (!existsSync(state)) throw new Error("map-pane: no map was opened with --browser");
  const { pid, url, log, socket, instance } = JSON.parse(readFileSync(state, "utf8"));
  // A Unix socket name can be reused after a crash. Check old records too.
  if (socket) {
    const signal = AbortSignal.timeout(DISCOVERY_TIMEOUT_MS);
    const info = await request(socket, "/api/info", undefined, signal).catch(() => null);
    if (info && (info.pid !== pid || info.url !== url || info.instance !== instance)) {
      throw new Error("map-pane: the recorded socket belongs to another bridge. Left it running.");
    }
    if (info) await request(socket, "/shutdown", { instance }, signal).catch(() => {});
  }
  // Wait for it to go. Ask its TCP port: a bridge can run without its socket, and another bridge can reuse the port.
  // No answer by the deadline counts as running: the port may belong to another program that never answers.
  const signal = AbortSignal.timeout(5000);
  const runs = () => fetch(`${url}api/info`, { signal }).then((r) => r.json()).then((info) => info.pid === Number(pid), () => signal.aborted);
  while (await runs()) {
    if (signal.aborted) throw new Error(`map-pane: cannot confirm that the bridge at ${url} stopped; check process ${pid}`);
    await sleep(100);
  }
  rmSync(state, { force: true });
  rmSync(log, { force: true });
  // shortcut: a browser tab cannot be closed from here; it stays open and shows that the connection is lost.
  console.log(JSON.stringify({ closed: url }));
}

async function pane() {
  let child, ended = false;
  const end = (signal) => {
    ended = true;
    // Pass it on and wait: the pane restores the terminal. On Windows the console tells the pane, and a kill would skip that.
    if (!IS_WINDOWS) child?.kill(signal);
  };
  const { url, started } = await locked(async () => {
    // One map per user: show a running bridge's map. Its start view stays; MAP_PANE_* apply only to a bridge started here.
    const running = await runningBridge();
    // Only now: until here a signal leaves nothing behind, so it may end a launcher that waits for the lock or for a bridge.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, end);
    if (running) return { url: running.page ?? running.url };
    // Ctrl-C in the terminal reaches the bridge too: that is an end, not a failed start.
    const started = await startBridge({ detached: false }).catch((error) => { if (!ended) throw error; });
    return { url: started?.page, started };
  });
  let code = 0;
  if (!ended) {
    // embedded: the page hides its connection badge inside a pane.
    const embedded = new URL(url);
    embedded.searchParams.set("embedded", "1");
    child = spawn(process.execPath, [PANE], { stdio: "inherit", env: { ...process.env, MAP_PANE_URL: embedded.href } });
    code = await new Promise((done) => child.on("exit", (status) => done(status ?? 1)));
  }
  if (started) {
    const { child: bridge, socket, log } = started;
    const gone = bridge.exitCode === null && bridge.signalCode === null && new Promise((done) => bridge.on("exit", done));
    // The launcher's own bridge goes with the pane: ask it to clean up, else end it.
    if (!(socket && (await stopBridge(socket)))) bridge.kill();
    await gone;
    rmSync(log, { force: true });
  }
  process.exit(code);
}

async function main() {
  const flag = process.argv[2];
  if (flag === "--browser") return browser();
  if (flag === "--close") return locked(close);
  if (flag === "--split") throw new Error("--split needs macOS and Ghostty; use --browser");
  if (flag && flag !== "--pane") throw new Error(`unknown option ${flag}; use --browser, --close, or no option`);
  return pane();
}

if (import.meta.main) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
