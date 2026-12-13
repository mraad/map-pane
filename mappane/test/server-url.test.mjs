import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { EventEmitter, once } from "node:events";
import { serverReady } from "./helpers/server-url.mjs";

test("server URL waits for a complete line across stdout chunks", async (t) => {
  const child = spawn(process.execPath, ["-e", `
    process.stdout.write('http://127.0.');
    setTimeout(() => process.stdout.write('0.1:8765/\\npage: http://127.0.0.1:8765/?k=abc\\nextra output\\n'), 50);
  `]);
  t.after(() => child.kill());
  assert.equal((await serverReady(child)).page, "http://127.0.0.1:8765/?k=abc");
});

for (const [name, source, message, timeout] of [
  ["early exit", "console.error('port unavailable'); process.exitCode = 1", /exited.*1.*port unavailable/],
  ["invalid URL", "console.log('not a URL')", /invalid URL/],
  ["page URL without its key", "console.log('bridge: http://127.0.0.1:8765/\\npage: http://127.0.0.1:8765/')", /invalid page URL/],
  ["missing URL", "setInterval(() => {}, 1000)", /timed out/, 100],
]) {
  test(`server startup reports ${name}`, async (t) => {
    const child = spawn(process.execPath, ["-e", source]);
    t.after(() => child.kill());
    await assert.rejects(serverReady(child, { timeout }), message);
  });
}

test("server startup reports spawn errors", async () => {
  const child = spawn("/nonexistent/map-pane-test-server");
  await assert.rejects(serverReady(child), /ENOENT/);
});

// Emit exact chunks: OS pipe buffering must not decide whether a fragmentation test passes.
function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), kills: 0,
    kill() { this.kills++; },
  });
}
function released(child) {
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
  assert.equal(child.listenerCount("error"), 0);
  assert.equal(child.listenerCount("close"), 0);
}

test("socket startup buffers URL and socket lines, and does not stop at TCP readiness", async () => {
  const child = fakeChild();
  const ready = serverReady(child, { socket: true });
  let settled = false;
  ready.then(() => { settled = true; });
  child.stdout.emit("data", "bri");
  child.stdout.emit("data", "dge: http://127.0.0.1:8765/\npage: http://127.0.0.1:8765/?k=a");
  child.stdout.emit("data", "bc\n");
  await Promise.resolve();
  assert.equal(settled, false, "TCP readiness is not command readiness");
  child.stdout.emit("data", "SOCK");
  child.stdout.emit("data", "ET /tmp/a socket.sock\nextra output\n");
  assert.deepEqual(await ready, { url: "http://127.0.0.1:8765/", page: "http://127.0.0.1:8765/?k=abc", key: "abc", socket: "/tmp/a socket.sock" });
  assert.equal(child.kills, 0);
  released(child);
});

test("socket failure after the URL reports fragmented stderr and kills the child", async () => {
  const child = fakeChild();
  const ready = assert.rejects(serverReady(child, { socket: true }), /command socket failed: command socket: permission denied/);
  child.stdout.emit("data", "bridge: http://127.0.0.1:8765/\npage: http://127.0.0.1:8765/?k=abc\n");
  child.stderr.emit("data", "command soc");
  child.stderr.emit("data", "ket: permission denied\n");
  await ready;
  assert.equal(child.kills, 1);
  released(child);
});

for (const socket of [false, true]) {
  test(`early exit before ${socket ? "socket" : "URL"} readiness retains diagnostics`, async () => {
    const child = fakeChild();
    const ready = assert.rejects(serverReady(child, { socket }), /exited before.*1.*startup diagnostic/);
    if (socket) child.stdout.emit("data", "bridge: http://127.0.0.1:8765/\n");
    child.stderr.emit("data", "startup diagnostic\n");
    child.emit("close", 1, null);
    await ready;
    released(child);
  });
}

for (const allowDown of [false, true]) {
  test(`BRIDGE down is ${allowDown ? "an explicit expected outcome" : "a startup error"}`, async () => {
    const child = fakeChild();
    const ready = serverReady(child, { allowDown, socket: true });
    const checked = allowDown ? ready : assert.rejects(ready, /Server startup failed: bad settings/);
    child.stdout.emit("data", "BRIDGE do");
    child.stdout.emit("data", "wn bad settings\n");
    const result = await checked;
    if (allowDown) assert.deepEqual(result, { down: "bad settings" });
    assert.equal(child.kills, allowDown ? 0 : 1);
    released(child);
  });
}

test("a missing socket times out even after TCP is ready", async () => {
  const child = fakeChild();
  const ready = assert.rejects(serverReady(child, { socket: true, timeout: 50 }), /command socket timed out/);
  child.stdout.emit("data", "bridge: http://127.0.0.1:8765/\npage: http://127.0.0.1:8765/?k=abc\n");
  await ready;
  assert.equal(child.kills, 1);
  released(child);
});

test("failed startup stops a real stalled child without caller cleanup", async (t) => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  t.after(() => child.kill());
  const closed = once(child, "close");
  await assert.rejects(serverReady(child, { timeout: 100 }), /timed out/);
  await closed;
  assert.equal(child.killed, true);
  // once() may attach its own listeners; the startup helper's data listeners are gone.
  assert.equal(child.stdout.listenerCount("data"), 0);
  assert.equal(child.stderr.listenerCount("data"), 0);
});
