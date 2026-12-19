#!/usr/bin/env node
import http from "node:http";
import { copyFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text as readText } from "node:stream/consumers";
import { createHash, randomBytes } from "node:crypto";
import { BASEMAPS, HELP, URL_LAYERS, parseCommand, portalRoot } from "../web/commands.js";
import { IS_WINDOWS, openUrl, ownerId, windowsPipe } from "./platform.mjs";

// An owner-only folder: on Linux tmpdir() is the shared /tmp, where another user could create a socket
// with our name (even at the path of a bridge that just exited) and receive a login token.
// On Windows tmpdir() is already the user's own %TEMP%; the folder holds registry files, not sockets (below).
const SOCKET_DIR = join(tmpdir(), `map-pane-${ownerId()}`);
// Windows: a bridge listens on a named pipe (random part in its name) and lists it in command-<pid>.pipe, so the CLI finds it.
// `secret` is required there; macOS and Linux ignore it.
export const commandSocket = (pid, secret) => (IS_WINDOWS ? windowsPipe(pid, secret) : join(SOCKET_DIR, `command-${pid}.sock`));
const registryFile = (pid) => join(SOCKET_DIR, `command-${pid}.pipe`);
/** Windows: tell the CLI which pipe the bridge with this pid listens on. */
export function registerPipe(pid, pipe) {
  writeFileSync(registryFile(pid), pipe, { mode: 0o600 });
}
export function unregisterPipe(pid) {
  rmSync(registryFile(pid), { force: true });
}
/** The socket folder, created if needed; throws unless it is a real folder that only this user owns and opens. */
export function socketDir() {
  mkdirSync(SOCKET_DIR, { recursive: true, mode: 0o700 });
  // Windows has no uid or mode bits to check: %TEMP% belongs to the user's profile.
  if (IS_WINDOWS) return SOCKET_DIR;
  const info = lstatSync(SOCKET_DIR);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
    throw new Error(`${SOCKET_DIR} must be a folder that only you own (chmod 700)`);
  }
  return SOCKET_DIR;
}

/** The bridges' sockets (named pipes on Windows), newest first. Each is {path, registry?}: registry is a Windows file to drop when its pipe is gone. */
async function findSockets() {
  const dir = socketDir();
  const entries = await readdir(dir);
  const suffix = IS_WINDOWS ? ".pipe" : ".sock";
  const candidates = await Promise.all(entries.filter((name) => name.startsWith("command-") && name.endsWith(suffix)).map(async (name) => {
    const file = join(dir, name);
    const info = await stat(file).catch(() => null);
    if (!info) return null;
    if (IS_WINDOWS) {
      const path = (await readFile(file, "utf8").catch(() => "")).trim();
      return info.isFile() && path.startsWith("\\\\.\\pipe\\") ? { path, registry: file, time: info.mtimeMs } : null;
    }
    return info.isSocket() ? { path: file, time: info.mtimeMs } : null;
  }));
  return candidates.filter(Boolean).sort((a, b) => b.time - a.time);
}

// One request to the bridge over its socket. POST /cmd answers {ok, result, error, state}.
export function request(socketPath, path, body, signal) {
  return new Promise((ok, fail) => {
    const req = http.request({ socketPath, path, signal, method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" } }, (res) => {
      readText(res).then((text) => {
        const reply = JSON.parse(text);
        if (res.statusCode !== 200 || reply.ok === false) throw Object.assign(new Error(reply.error ?? `HTTP ${res.statusCode}`), reply.noPage ? { noMap: true } : {});
        ok(reply);
      }).catch(reject);
    });
    // A timeout reads as the signal's reason, whether it hits the connection or the body.
    const reject = (error) => fail(signal?.aborted ? signal.reason : error);
    req.setTimeout(125_000, () => req.destroy(new Error("Map command timed out")));
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

// A parsed CLI command (parseCommand) as the bridge's {op, args}. clear is the bridge's own /clear.
// Data commands keep the current extent (zoomTo false); run zoom afterwards.
export function toOp(command) {
  const { command: name, ...input } = command;
  if (Object.hasOwn(URL_LAYERS, name)) return { op: "add_layer", args: { type: URL_LAYERS[name], url: input.url, zoomTo: false } };
  switch (name) {
    case "extent": return { op: "extent", args: {} };
    case "zoom": return { op: "zoom", args: input.value ? { layer: input.value } : {} };
    case "go_to": return input.mode === "location"
      ? { op: "go_to", args: { location: input.location } }
      : { op: "go_to", args: { center: [input.longitude, input.latitude], ...(input.zoom !== undefined && { zoom: input.zoom }) } };
    case "remove": return { op: "remove_layer", args: { id: input.layer } };
    case "reorder": return { op: "reorder_layer", args: { id: input.layer, index: input.position } };
    case "update-layer": {
      const { layer, title, renderer, labels, filter, opacity, visible } = input;
      const args = { id: layer };
      if (title !== undefined) args.title = title;
      if (renderer !== undefined) args.renderer = renderer;
      if (labels !== undefined) args.labelingInfo = labels && [labels].flat();
      if (filter !== undefined) args.definitionExpression = filter;
      if (opacity !== undefined) {
        args.opacity = opacity.trim() ? Number(opacity) : NaN;
        if (!(args.opacity >= 0 && args.opacity <= 1)) throw new Error("--opacity must be between 0 and 1");
      }
      if (visible !== undefined) {
        if (!["true", "false"].includes(visible)) throw new Error("--visible must be true or false");
        args.visible = visible === "true";
      }
      if (Object.keys(args).length < 2) {
        throw new Error("update-layer needs at least one of --title, --renderer, --labels, --filter, --opacity, --visible");
      }
      return { op: "update_layer", args };
    }
    case "screenshot": return { op: "screenshot", args: {} };
    case "basemap":
      if (input.list) return { op: "list_basemaps", args: {} };
      return input.value ? { op: "set_basemap", args: { basemap: input.value } } : { op: "get_basemap", args: {} };
    case "login": return { op: "login", args: input };
    case "save-webmap": return { op: "save_webmap", args: { title: input.title } };
    case "geopackage": return { op: "geopackage", args: input };
    case "graphics": return { op: "graphics", args: input };
    case "js": {
      const args = { code: input.code, ...(input.readOnly && { readOnly: true }) };
      if (input.timeout !== undefined) {
        args.timeoutMs = Number(input.timeout);
        if (!(args.timeoutMs >= 1000 && args.timeoutMs <= 60000)) throw new Error("--timeout must be between 1000 and 60000 ms");
      }
      return { op: "run_js", args };
    }
    default: throw new Error(`Unknown map command: ${name}`);
  }
}

const FLAGS = { graphics: ["title", "renderer", "labels"], "update-layer": ["title", "renderer", "labels", "filter", "opacity", "visible"], login: ["portal-url", "client-id", "redirect-uri"], js: ["timeout"] };
const LOGIN_WAIT = 5 * 60_000;

// OAuth 2.0 authorization code with PKCE (public client, no secret) and a loopback redirect.
// Returns the token for the page; the CLI never prints it.
async function signIn({ portalUrl, clientId, redirectUri }) {
  if (!clientId) throw new Error("login needs a client ID: pass --client-id or set MAP_PANE_CLIENT_ID");
  const portal = portalRoot(portalUrl);
  const redirect = new URL(redirectUri);
  if (redirect.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(redirect.hostname) || !redirect.port) {
    throw new Error("The redirect URI must be http://127.0.0.1:<port>/<path> or http://localhost:<port>/<path>");
  }
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(16).toString("base64url");
  const authorize = `${portal}/sharing/rest/oauth2/authorize?${new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: redirectUri, state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  })}`;
  const code = await new Promise((ok, fail) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      server.close();
      if (error) fail(error); else ok(value);
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, redirectUri);
      if (url.pathname !== redirect.pathname) return res.writeHead(404).end();
      const error = url.searchParams.get("error_description") ?? url.searchParams.get("error");
      const valid = url.searchParams.get("state") === state && url.searchParams.get("code");
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", connection: "close" })
        .end(valid ? "Signed in. You can close this tab." : `Sign-in failed: ${error ?? "invalid response"}`);
      finish(valid ? null : new Error(`Sign-in failed: ${error ?? "invalid state or missing code"}`), url.searchParams.get("code"));
    });
    const timer = setTimeout(() => finish(new Error("Sign-in timed out after 5 minutes")), LOGIN_WAIT);
    server.on("error", (error) => finish(error.code === "EADDRINUSE"
      ? new Error(`Port ${redirect.port} is busy: another login is waiting, or set --redirect-uri`) : error));
    server.listen(Number(redirect.port), redirect.hostname, () => {
      console.error(`Open this URL to sign in:\n${authorize}`);
      if (process.env.MAP_PANE_OPEN !== "0" && (process.platform === "darwin" || IS_WINDOWS)) openUrl(authorize);
    });
  });
  const response = await fetch(`${portal}/sharing/rest/oauth2/token`, { method: "POST", redirect: "error", body: new URLSearchParams({
    grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, f: "json",
  }) });
  const token = await response.json().catch(() => ({}));
  if (!token.access_token) throw new Error(`Token request failed: ${token.error?.message ?? token.error_description ?? `HTTP ${response.status}`}`);
  // The page refuses a login without these; fail here with the reason, not after a confusing page error.
  if (!Number.isFinite(token.expires_in) || !token.username) throw new Error("Token response has no expires_in or username");
  return {
    portalUrl: portal, clientId, token: token.access_token, expires: Date.now() + token.expires_in * 1000,
    userId: token.username, refreshToken: token.refresh_token,
  };
}

// The session `arcctl login` saved, for the page: arcctl stays its only writer, and the token is never printed.
// shortcut: reads arcctl's config.json session; switch to an `arcctl auth token --json` command if arcctl adds one.
export async function arcctlSession({ portalUrl } = {}) {
  // arcctl's own order: ARCCTL_CONFIG_DIR, then ./.arcctl if it exists, then ~/.arcctl.
  const dir = process.env.ARCCTL_CONFIG_DIR || (existsSync(".arcctl") ? ".arcctl" : join(homedir(), ".arcctl"));
  const file = join(dir, "config.json");
  const info = await stat(file).catch(() => null);
  if (!info) throw new Error(`No arcctl session: ${file} does not exist. Run arcctl login first`);
  // Windows reports no owner or mode bits; the file sits in the user's own profile folder.
  if (!IS_WINDOWS && (info.uid !== process.getuid() || info.mode & 0o077)) throw new Error(`${file} must belong to you and be private (chmod 600)`);
  const { session } = JSON.parse(await readFile(file, "utf8"));
  if (!session?.token || !session.portal) throw new Error(`No arcctl session in ${file}. Run arcctl login first`);
  if (!session.refresh_token || !session.client_id) throw new Error("The arcctl session cannot renew (generateToken login?). Run arcctl login (OAuth) first");
  if (session.refresh_expires_at && Date.parse(session.refresh_expires_at) < Date.now()) throw new Error("The arcctl session has expired. Run arcctl login again");
  const portal = portalRoot(session.portal);
  // Never send arcctl's token to a portal other than the one that issued it.
  if (portalUrl && portalRoot(portalUrl) !== portal) throw new Error(`The arcctl session is for ${portal}, not ${portalUrl}`);
  const post = async (path, form) => {
    const response = await fetch(`${portal}/sharing/rest/${path}`, { method: "POST", redirect: "error", body: new URLSearchParams({ ...form, f: "json" }) });
    const reply = await response.json().catch(() => ({}));
    if (reply.error || !response.ok) throw new Error(`${path} failed: ${reply.error?.message ?? reply.error_description ?? `HTTP ${response.status}`}`);
    return reply;
  };
  let token = session.token;
  let expires = Date.parse(session.expires_at);
  // Renewed in memory only: arcctl renews its own copy when it next needs one.
  if (!(expires - Date.now() > 60_000)) {
    const renewed = await post("oauth2/token", { grant_type: "refresh_token", client_id: session.client_id, refresh_token: session.refresh_token });
    if (!renewed.access_token || !Number.isFinite(renewed.expires_in)) throw new Error("Token refresh failed: no access_token or expires_in");
    token = renewed.access_token;
    expires = Date.now() + renewed.expires_in * 1000;
  }
  // arcctl does not keep the user name; the page needs it. The token goes in the form body, never in a URL.
  const { username } = await post("community/self", { token });
  if (!username) throw new Error("community/self returned no username");
  return { portalUrl: portal, clientId: session.client_id, token, expires, userId: username, refreshToken: session.refresh_token };
}

/** A client of one map: the socket given, else MAP_PANE_SOCKET, else the newest running map (stale sockets skipped). */
export function connect({ socket } = {}) {
  const pinned = socket || process.env.MAP_PANE_SOCKET;
  const send = async (path, body, signal) => {
    // Listed on every call: a map that restarted has a new socket.
    for (const target of pinned ? [{ path: pinned }] : await findSockets()) {
      try {
        return await request(target.path, path, body, signal);
      } catch (error) {
        const unreachable = ["ENOENT", "ECONNREFUSED"].includes(error.code);
        // An exiting bridge can drop a connection unanswered: only a read is safe to try on the next map.
        const dropped = body === undefined && ["ECONNRESET", "EPIPE"].includes(error.code);
        if (!unreachable && !dropped) throw Object.assign(error, { socket: target.path });
        if (pinned) throw Object.assign(error, { noMap: true });
        // A killed Windows bridge leaves its registry file behind: drop it once its pipe is gone.
        if (unreachable && target.registry) rmSync(target.registry, { force: true });
      }
    }
    throw Object.assign(new Error("No running map found. Start bin/map-pane --split (or --browser) first."), { noMap: true });
  };
  return {
    /** One bridge op, {op, args} as toOp builds it; resolves its result. */
    command: async (op) => (await send("/cmd", op)).result,
    info: (signal) => send("/api/info", undefined, signal),
    clear: async () => (await send("/clear", {})).state,
  };
}

/** The CLI as a call: run(["go_to", "location", "Tokyo"]) resolves what map-command prints; errors throw. */
export async function run(argv, { stdin = process.stdin, socket } = {}) {
  const [name, ...args] = argv.map(String);
  const options = {};
  for (const flag of FLAGS[name] ?? []) {
    const index = args.indexOf(`--${flag}`);
    if (index < 0) continue;
    const [, value] = args.splice(index, 2);
    // An empty filter clears it.
    if (value === undefined || (!value && flag !== "filter")) throw new Error(`--${flag} needs a value`);
    options[flag] = value;
  }
  for (const flag of ["renderer", "labels"]) {
    const value = options[flag];
    if (value) options[flag] = JSON.parse(/^\s*[[{]/.test(value) ? value : await readFile(value, "utf8"));
  }
  // Boolean flags: login --arcctl uses a saved session; js --read-only prevents replay.
  if (name === "login" && args.includes("--arcctl")) {
    args.splice(args.indexOf("--arcctl"), 1);
    options.arcctl = true;
  }
  if (name === "js" && args.includes("--read-only")) {
    args.splice(args.indexOf("--read-only"), 1);
    options.readOnly = true;
  }
  let text = args.join(" ");
  if (name === "graphics" && !text.trimStart().startsWith("{")) {
    if (!text || text === "-") {
      text = await readText(stdin);
    } else text = await readFile(text, "utf8");
  }
  // js: standard input, a .js/.mjs file (a name with spaces must exist: code can end in ".js" too), or the code itself.
  if (name === "js") {
    if (!text || text === "-") text = await readText(stdin);
    else if (/\.m?js$/.test(text) && (!/\s/.test(text) || (await stat(text).catch(() => null))?.isFile())) text = await readFile(text, "utf8");
  }
  // The page cannot write files: the bridge writes the screenshot PNG, and the CLI copies it to `file`.
  // login flags configure the sign-in here; they are not sent to the page.
  const { file, ...command } = name === "--info" ? {} : { ...parseCommand(`${name} ${text}`), ...(name === "login" ? {} : options) };
  let map = connect({ socket });
  if (name === "--info") return map.info();
  if (command.command === "clear") return map.clear();
  if (command.command === "login") {
    // Keep the same bridge through the browser round trip, even if a newer map opens.
    const target = (await map.info()).socket;
    if (!target) throw new Error("The map has no command socket");
    map = connect({ socket: target });
    await map.command(toOp({ command: "extent" })); // Fail before the sign-in if no map is ready.
    if (options.arcctl) Object.assign(command, await arcctlSession({ portalUrl: options["portal-url"] || process.env.MAP_PANE_PORTAL_URL }));
    else Object.assign(command, await signIn({
      portalUrl: options["portal-url"] || process.env.MAP_PANE_PORTAL_URL || "https://www.arcgis.com",
      clientId: options["client-id"] || process.env.MAP_PANE_CLIENT_ID,
      redirectUri: options["redirect-uri"] || process.env.MAP_PANE_REDIRECT_URI || "http://127.0.0.1:8766/",
    }));
  }
  // Sign-in status lives in the map page: with no map, list the built-in ids only.
  if (command.list) {
    return map.command(toOp(command)).catch((error) => {
      if (!error.noMap) throw error;
      console.error("No running map: the sign-in status is unknown. Styles need login; portal basemaps need a running map.");
      return BASEMAPS;
    });
  }
  let result = await map.command(toOp(command));
  // The bridge saves the PNG in its data folder: copy it to the file asked for.
  if (file) {
    try {
      await copyFile(result.path, file);
    } finally {
      if (result?.path) await rm(result.path, { force: true }); // the bridge keeps its copy until it stops otherwise
    }
    result = { file: resolve(file), width: result.width, height: result.height };
  }
  return result;
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "--help") return console.log(`Usage: bin/map-command <command>\n${HELP.replace("<GeoJSON>", "<file | - | inline JSON>").replaceAll("<JSON>", "<file | inline JSON>").replace("<code>", "<file.js | - | inline code>")}\n\nTargets the newest map. Set MAP_PANE_SOCKET to choose another map.\nbin/map-command --info prints the page URL of the map it targets.`);
  console.log(JSON.stringify(await run(argv), null, 2));
}

if (import.meta.main) main().catch((error) => { console.error(`map-command: ${error.message}`); process.exitCode = 1; });
