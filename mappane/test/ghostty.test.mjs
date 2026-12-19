// Exercise the Linux launcher on any Unix host without opening a desktop window.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// The key travels in an owner-only file, never on a command line; the launcher in the new terminal reads and deletes it.
function readToken(item, launcher, { PATH }) {
  const [, file] = /^MAP_PANE_TOKEN_FILE=(.+)$/.exec(item);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const bin = mkdtempSync(join(tmpdir(), "ghostty-node-"));
  try {
    writeFileSync(join(bin, "node"), '#!/bin/sh\nprintf "%s|%s" "$MAP_PANE_TOKEN" "${MAP_PANE_TOKEN_FILE-unset}"\n', { mode: 0o755 });
    const env = { PATH: `${bin}:${PATH}`, MAP_PANE_TOKEN_FILE: file };
    assert.equal(execFileSync(launcher, [], { env, encoding: "utf8" }), "key|unset");
    assert.ok(!existsSync(file), "the key file is gone");
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

test("Linux tab launches the pane with intact environment arguments", { skip: process.platform === "win32" }, (t) => {
  const bin = mkdtempSync(join(tmpdir(), "ghostty-test-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Linux\n", { mode: 0o755 });
  writeFileSync(join(bin, "ghostty"), '#!/bin/sh\nprintf "%s\\0" "$@"\n', { mode: 0o755 });
  const launcher = fileURLToPath(new URL("../bin/map-pane", import.meta.url));
  const env = { PATH: bin + ":" + process.env.PATH, CHROME: "/a path/chrome", PORT: "8123", MAP_PANE_TOKEN: "key", MAP_PANE_TIMEOUT_MS: "20000" };
  const args = execFileSync(launcher, ["--tab"], { env, encoding: "utf8" }).split("\0");
  readToken(args.splice(-3, 1)[0], launcher, env);
  assert.deepEqual(args, ["+new-tab", "-e", "env", "PATH=" + env.PATH, "CHROME=" + env.CHROME, "PORT=8123", "MAP_PANE_TIMEOUT_MS=20000", launcher, ""]);
});

test("macOS split types a short line and passes settings as the environment", { skip: process.platform === "win32" }, (t) => {
  const bin = mkdtempSync(join(tmpdir(), "ghostty-test-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\necho ttys001\n", { mode: 0o755 });
  // Print the typed line, then each environment item (argv 5 on), NUL-separated.
  writeFileSync(join(bin, "osascript"), '#!/bin/sh\nshift\nprintf "%s\\0" "$1"\nshift 3\nprintf "%s\\0" "$@"\n', { mode: 0o755 });
  const launcher = fileURLToPath(new URL("../bin/map-pane", import.meta.url));
  // A long PATH must not reach the typed line: macOS drops a canonical-mode line over 1024 bytes.
  const env = { PATH: bin + ":" + process.env.PATH + ":/x".repeat(600), CHROME: "/a path/chrome", PORT: "8123", MAP_PANE_TOKEN: "key", MAP_PANE_TIMEOUT_MS: "20000" };
  const [typed, ...vars] = execFileSync(launcher, ["--split"], { env, encoding: "utf8" }).split("\0");
  assert.ok(typed.length < 1024, typed);
  readToken(vars.splice(-3, 1)[0], launcher, env);
  assert.deepEqual(vars, ["PATH=" + env.PATH, "CHROME=" + env.CHROME, "PORT=8123", "MAP_PANE_TIMEOUT_MS=20000", "MAP_PANE_PATH=" + env.PATH, ""]);
  // Startup files that replace PATH (here: no node on it) must not stop the launcher.
  writeFileSync(join(bin, "node"), '#!/bin/sh\nprintf "%s" "$CHROME"\n', { mode: 0o755 });
  const shell = { PATH: "/usr/bin:/bin", MAP_PANE_PATH: env.PATH, CHROME: env.CHROME };
  assert.equal(execFileSync("/bin/bash", ["-c", typed], { env: shell, encoding: "utf8" }), env.CHROME);
});

test("macOS split takes a side, right by default, and rejects others", { skip: process.platform === "win32" }, (t) => {
  const bin = mkdtempSync(join(tmpdir(), "ghostty-test-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\necho ttys001\n", { mode: 0o755 });
  writeFileSync(join(bin, "osascript"), '#!/bin/sh\nprintf "%s" "$4"\n', { mode: 0o755 });
  const launcher = fileURLToPath(new URL("../bin/map-pane", import.meta.url));
  const env = { PATH: bin + ":" + process.env.PATH };
  const side = (...a) => execFileSync(launcher, ["--split", ...a], { env, encoding: "utf8" });
  assert.equal(side(), "right");
  assert.deepEqual(["right", "left", "top", "bottom"].map((s) => side(s)), ["right", "left", "up", "down"]);
  assert.throws(() => side("middle"), (e) => /takes right, left, top or bottom/.test(e.stderr));
});
