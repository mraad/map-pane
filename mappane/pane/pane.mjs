#!/usr/bin/env node
// Shows a web page in this terminal: headless Chrome renders it, frames go out
// as Kitty graphics, mouse and keys go back through the Chrome DevTools Protocol.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { dprOf, kittyFrame, parseInput, toCdp } from "./lib.mjs";
import { chromePath, gpuFlags, IS_WINDOWS, keychainFlags } from "../cli/platform.mjs";

const CHROME = chromePath();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
// Metal GPU (macOS only): 2.6x faster first draw than SwiftShader in the 2026-11-09 benchmark. The rest are puppeteer's quiet defaults.
const CHROME_FLAGS = [
  ...gpuFlags(),
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-background-networking",
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
  "--disable-component-update",
  "--disable-default-apps",
  "--disable-extensions",
  "--disable-sync",
  "--metrics-recording-only",
  "--mute-audio",
  "--password-store=basic",
  ...keychainFlags(),
];

// Start headless Chrome on a throwaway profile and open url. Returns a small CDP client.
// CDP runs over a pipe (Chrome's fds 3 and 4, messages end in NUL), not a port: any local account can connect to a
// port, read the page URL with the bridge key and drive the page.
// scale: device pixels per CSS pixel. Screencast frames follow it only when Chrome starts with it:
// Emulation.setDeviceMetricsOverride's deviceScaleFactor leaves them at CSS size.
export async function openPage(url, { signal, timeout = 15_000, scale = 1 } = {}) {
  const startup = AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]);
  startup.throwIfAborted();
  const profile = mkdtempSync(join(tmpdir(), "map-pane-"));
  const chrome = spawn(
    CHROME,
    ["--headless=new", "--remote-debugging-pipe", `--user-data-dir=${profile}`, ...CHROME_FLAGS, `--force-device-scale-factor=${scale}`, "--hide-scrollbars", "about:blank"],
    // TMPDIR inside the profile: Linux Chrome leaves org.chromium.Chromium.* temp files that a SIGKILL never removes.
    // detached: its own process group, so close() can kill the helper processes too (POSIX only).
    { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], env: { ...process.env, TMPDIR: profile }, detached: !IS_WINDOWS },
  );
  const [, , , toChrome, fromChrome] = chrome.stdio;
  let lastId = 0, session, connected = true;
  const pending = new Map();
  const handlers = {};
  const disconnect = () => {
    if (!connected) return;
    connected = false;
    for (const { fail } of pending.values()) fail(new Error("Chrome closed"));
    pending.clear();
    handlers.close?.();
  };
  const request = (method, params, sessionId) =>
    new Promise((ok, fail) => {
      if (!connected) return fail(new Error("Chrome closed"));
      pending.set(++lastId, { ok, fail });
      toChrome.write(`${JSON.stringify({ id: lastId, method, params, sessionId })}\0`);
    });
  const onMessage = (msg) => {
    if (!msg.id) {
      if (msg.method === "Target.detachedFromTarget" && msg.params.sessionId === session) return disconnect();
      return msg.sessionId === session && handlers[msg.method]?.(msg.params);
    }
    const reply = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reply?.fail(new Error(msg.error.message));
    else reply?.ok(msg.result);
  };
  let partial = "";
  fromChrome.setEncoding("utf8");
  fromChrome.on("data", (chunk) => {
    const [head, ...rest] = chunk.split("\0");
    partial += head;
    for (const next of rest) {
      const message = partial;
      partial = next;
      onMessage(JSON.parse(message));
    }
  });
  fromChrome.on("close", disconnect);
  for (const pipe of [toChrome, fromChrome]) pipe.on("error", disconnect); // Chrome died: a write gets EPIPE
  const close = () => {
    disconnect();
    // SIGKILL: a graceful shutdown still writes to the profile while it is deleted. The whole group: on Linux the
    // helper processes outlive the main one and recreate the profile after it is deleted.
    try { process.kill(-chrome.pid, "SIGKILL"); } catch { chrome.kill("SIGKILL"); }
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  };
  let abort;
  const cancelled = new Promise((_, fail) => {
    abort = () => fail(startup.reason);
    startup.addEventListener("abort", abort, { once: true });
  });
  const wait = (promise) => Promise.race([promise, cancelled]);
  try {
    let log = "";
    const onData = (d) => { log += d; };
    chrome.stderr.on("data", onData);
    const failed = new Promise((_, fail) => {
      chrome.on("error", (e) => fail(new Error(`cannot start Chrome at ${CHROME}: ${e.message}`)));
      // close, not exit: stderr is complete then.
      chrome.on("close", (code) => fail(new Error(`Chrome exited with code ${code}: ${log}`)));
    });
    failed.catch(() => {}); // after the start, the pipe reports a Chrome that dies
    // Chrome that dies at startup also closes the pipe: wait for `failed`, which says why.
    const attached = (async () => {
      for (;;) {
        const { targetInfos } = await request("Target.getTargets");
        const target = targetInfos.find(({ type }) => type === "page");
        if (target) return (await request("Target.attachToTarget", { targetId: target.targetId, flatten: true })).sessionId;
        await sleep(20); // Chrome can answer before its first tab exists
      }
    })().catch((error) => (connected ? Promise.reject(error) : failed));
    session = await wait(Promise.race([attached, failed]));
    chrome.stderr.off("data", onData);
    chrome.stderr.resume(); // keep draining, or Chrome can block on a full pipe
    const send = (method, params = {}) => request(method, params, session);
    // Navigate over CDP so the URL keeps its #fragment.
    await wait(send("Page.navigate", { url }));
    return {
      send,
      on: (method, fn) => { handlers[method] = fn; },
      close,
    };
  } catch (error) {
    close();
    if (startup.aborted) {
      throw startup.reason.name === "TimeoutError" ? new Error("Chrome startup timed out") : startup.reason;
    }
    throw error;
  } finally {
    startup.removeEventListener("abort", abort);
  }
}

async function main() {
  // The launcher passes the URL in the environment: it holds the bridge key, and other accounts can read a command line.
  const url = process.argv[2] ?? process.env.MAP_PANE_URL;
  delete process.env.MAP_PANE_URL;
  if (!url) {
    console.error("usage: pane.mjs <url> (or MAP_PANE_URL)");
    process.exit(1);
  }
  // Terminal pixels per CSS pixel: MAP_PANE_DPR, else worked out from each size report (dprOf).
  const fixedDpr = Number(process.env.MAP_PANE_DPR) || 0;
  let dpr = fixedDpr || 2;
  const out = process.stdout;
  const inp = process.stdin;
  const cols = () => out.columns ?? 80;
  const rows = () => out.rows ?? 24;

  const startup = new AbortController();
  const cancelStartup = () => startup.abort();
  for (const sig of SIGNALS) process.on(sig, cancelStartup);
  let page;
  try {
    // Chrome keeps its start scale: 2 stays sharp on Retina, and the terminal shrinks the frames on a 1x screen.
    page = await openPage(url, { signal: startup.signal, scale: fixedDpr || 2 });
  } catch (error) {
    if (startup.signal.aborted) return;
    throw error;
  } finally {
    for (const sig of SIGNALS) process.off(sig, cancelStartup);
  }
  const setSize = (cssW, cssH) =>
    page.send("Emulation.setDeviceMetricsOverride", {
      width: Math.round(cssW),
      height: Math.round(cssH),
      deviceScaleFactor: 0, // 0 keeps Chrome's --force-device-scale-factor: frames get one pixel per terminal pixel
      mobile: false,
    });

  let closed = false;
  const quit = (error) => {
    if (closed) return;
    closed = true;
    // delete the image, mouse off, show cursor, leave the alternate screen
    out.write("\x1b_Ga=d,d=I,i=1,q=2\x1b\\\x1b[?1016l\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l");
    inp.setRawMode?.(false);
    try {
      page.close();
    } catch (e) {
      error ??= e; // the exit below must still run
    }
    if (error) console.error(error);
    process.exit(error ? 1 : 0);
  };
  page.on("close", () => quit(new Error("Chrome closed")));
  for (const sig of SIGNALS) process.on(sig, () => quit());
  process.on("uncaughtException", quit);
  process.on("unhandledRejection", quit);

  // alternate screen, hide cursor, mouse: any motion (1003) + SGR (1006) + pixel coordinates (1016)
  out.write("\x1b[?1049h\x1b[?25l\x1b[?1003h\x1b[?1006h\x1b[?1016h");
  await setSize(cols() * 8, rows() * 16); // estimate until the terminal reports its pixel size
  const askSize = () => out.write("\x1b[14t"); // reply: CSI 4 ; height ; width t
  // SIGWINCH, not stdout "resize": a move to a screen with another scale changes only the pixel size.
  process.on("SIGWINCH", askSize);
  askSize();

  inp.setRawMode?.(true);
  inp.setEncoding("utf8");
  inp.on("data", (data) => {
    for (const ev of parseInput(data)) {
      if (ev.type === "quit") return quit();
      if (ev.type === "size") {
        dpr = fixedDpr || dprOf(ev.h / rows());
        setSize(ev.w / dpr, ev.h / dpr);
      } else for (const [method, params] of toCdp(ev, dpr)) page.send(method, params);
    }
  });
  inp.on("end", quit);

  // Chrome sends the next frame only after the ack. The ack waits for the
  // terminal to take the frame, so a slow terminal lowers the frame rate
  // and no queue builds up.
  page.on("Page.screencastFrame", ({ data, sessionId }) => {
    out.write(kittyFrame(data, cols(), rows()), () => page.send("Page.screencastFrameAck", { sessionId }));
  });
  await page.send("Page.startScreencast", { format: "png" });
}

if (import.meta.main) main().catch((e) => { console.error(e); process.exit(1); });
