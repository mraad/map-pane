import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPage } from "../pane/pane.mjs";

const PANE = join(import.meta.dirname, "..", "pane", "pane.mjs");

for (const [name, url, env, message] of [
  ["missing Chrome", "about:blank", { CHROME: "/nonexistent/map-pane-chrome" }, /cannot start Chrome/],
  ["invalid URL", "http://[", {}, /Cannot navigate to invalid URL/],
]) {
  test(`openPage cleans up after ${name}`, (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "open-page-test-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const child = spawnSync(process.execPath, [PANE, url], {
      env: { ...process.env, ...env, TMPDIR: tmp }, encoding: "utf8", timeout: 20_000,
    });
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.match(child.stderr, message);
    assert.deepEqual(readdirSync(tmp), [], "temporary Chrome profile was deleted");
  });
}

test("openPage reuses the initial tab and preserves URL fragments", { timeout: 20_000 }, async (t) => {
  const page = await openPage("data:text/html,<h1>test</h1>#fragment");
  t.after(() => page.close());
  const { targetInfos } = await page.send("Target.getTargets");
  assert.equal(targetInfos.filter(({ type }) => type === "page").length, 1);
  await t.waitFor(async () => {
    const { result } = await page.send("Runtime.evaluate", { expression: "location.hash" });
    assert.equal(result.value, "#fragment");
  }, { timeout: 5000 });
});

test("Chrome is driven over a pipe, with no DevTools port that another account could use", { timeout: 20_000 }, async (t) => {
  const page = await openPage("about:blank");
  t.after(() => page.close());
  const chrome = execFileSync("ps", ["-axww", "-o", "ppid=,args="], { encoding: "utf8" }).split("\n")
    .filter((line) => Number(line.trim().split(" ")[0]) === process.pid && line.includes("--user-data-dir="));
  assert.equal(chrome.length, 1);
  assert.match(chrome[0], /--remote-debugging-pipe/);
  assert.doesNotMatch(chrome[0], /--remote-debugging-port/);
});

test("openPage rejects pending and future requests after disconnect", { timeout: 5000 }, async (t) => {
  const page = await openPage("about:blank");
  t.after(() => page.close());
  const pending = page.send("Runtime.evaluate", { expression: "new Promise(() => {})", awaitPromise: true });
  const rejected = assert.rejects(pending, /Chrome closed/);
  page.close();
  await rejected;
  await assert.rejects(page.send("Runtime.evaluate", { expression: "1" }), /Chrome closed/);
});

test("openPage scale gives screencast frames in device pixels", { timeout: 20_000 }, async (t) => {
  const page = await openPage("data:text/html,<h1>scale</h1>", { scale: 2 });
  t.after(() => page.close());
  await page.send("Emulation.setDeviceMetricsOverride", { width: 300, height: 200, deviceScaleFactor: 0, mobile: false });
  const frame = new Promise((ok) => page.on("Page.screencastFrame", ok));
  await page.send("Page.startScreencast", { format: "png" });
  const png = Buffer.from((await frame).data, "base64");
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [600, 400], "PNG IHDR width and height");
  const { result } = await page.send("Runtime.evaluate", { expression: "[devicePixelRatio, innerWidth]", returnByValue: true });
  assert.deepEqual(result.value, [2, 300]);
});
