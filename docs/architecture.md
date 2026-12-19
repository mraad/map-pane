# Architecture

## Processes

```
agent (skill) or shell ── bin/map-command (cli/command.mjs) ──socket──> web/server.mjs (bridge, 127.0.0.1:<port>)
                                                                          │ SSE /events        ▲ POST /ack, /state
                                                                          ▼                    │
                                   every open map page: web/index.html + app.js (SDK 6.0 from the CDN)
                                     ├─ Kitty pane: headless Chrome run by pane/pane.mjs (Kitty graphics on stdout)
                                     └─ browser: bin/map-pane --browser, or any tab
```

- **Bridge** (`web/server.mjs`): one process. `bin/map-pane` starts one on port 0 when discovery finds no running bridge (detached with `--browser`, stopped by `--close`; a pane stops the one it started). Every launcher, including the pane opened by macOS `--split` or Linux `--tab`, finds or starts the bridge under `<tmpdir>/map-pane-<uid>/launch.lock`, and `--close` holds it too, so parallel calls start one bridge. Discovery has a five-second deadline. An unreachable explicit `MAP_PANE_SOCKET` stops the launch. The following fallback applies only to automatic discovery. A socket that is gone, refuses, or drops the connection unanswered is skipped; any other discovery error (a timeout included) ends the launch and names the socket. The bridge also listens on a Unix socket, `<tmpdir>/map-pane-<uid>/command-<pid>.sock`, mode 0600, in a folder that must be owner-only (0700; the bridge and CLI refuse another). On Windows it listens on a named pipe, `\\.\pipe\map-pane-<random>-<pid>`, and writes the name to `%TEMP%\map-pane-<user>\command-<pid>.pipe`. The pipe's default access list replaces the mode bits: only the user, administrators and SYSTEM can write. The name is not a secret, since Windows lists pipe names.
- **Pages**: any number. Each reads commands from `GET /events` (SSE) and runs them one at a time.
- **CLI** (`cli/command.mjs`): parses the ghostty-style verbs (`web/commands.js`), turns them into `{op, args}` (`toOp`), and posts them to the newest socket. `main()` only prints what the exported `run(argv)` returns; `connect()` is the socket client (used by `run`, importable as `map-pane`). Library and code-mode use: [code-mode.md](code-mode.md). `login` runs the PKCE flow in the CLI and sends the token as a `login` op; `login --arcctl` sends the session `arcctl login` saved instead.

## Bridge protocol

| Endpoint | Caller | Purpose |
|---|---|---|
| `GET /`, `/app.js`, `/map-commands.js`, `/commands.js`, `/geojson.js` | page | The page files, read once at start. No other path is served. |
| `GET /api/start` | page | The start view from `MAP_PANE_*` (`startView` in `web/commands.js`). |
| `GET /api/info` | CLI, launcher | `{url, page, pid, socket, instance}`. TCP omits the keyed page URL and the per-process instance ID and returns `null` for the socket. |
| `GET /events` | page | SSE: `event: version`, then `reset` + log replay + last view for a new page, then live commands. Ids are `<epoch>:<n>:<login id>`; a reconnecting page gets the last login if its id is newer. The final `sync` event gives the page its tab ID and the latest accepted state ID. After replay the page reports its active login ID and the IDs of successfully applied log entries in `applied` through `/ack`, with `upTo` from the `sync` event: an earlier entry it did not apply counts as failed there. Live changes carry `logged: true`. A failed login replay reports its tab, login ID and error immediately. A `cursor` event advances the login ID only after the page confirms a live or replayed login. A reconnect retries an unconfirmed login. |
| `POST /cmd {op, args}` | CLI | Sends a command to every page, except `save_webmap`, which runs on one page only. The first `ok` ack answers. An error answers only when every connected target page failed. A later page holds a logged command open only if it can replay it. Pending `run_js` commands wait only for their original targets. A failed logged command leaves the log, except when a page already replayed it. `503 noPage` when no page is open at intake or after preparation. A command discarded before dispatch is never logged. |
| `POST /ack`, `POST /state` | page | A command's answer (with the `tab` id the command carried), or a manual change, with the page's map state. Command answers carry `id`. Manual reports carry `stateId`, the last command or reset applied. The bridge ignores snapshots older than its newest accepted state and duplicate command snapshots. Login answers also carry `loginId`. Saving leaves the shared state and the page’s `stateId` unchanged. |
| `POST /link` | launcher | Returns a `/open/<random>` URL for `--browser`. Socket or pipe only. |
| `GET /open/<random>` | browser | Redirects to the page URL with its key. Works once, for 60 s, for the bridge's own user. |
| `POST /shutdown` | CLI, launcher | Stops the bridge and deletes its data folder. Socket or pipe only; TCP gets 403. `--close` checks PID, URL and instance ID against the browser record before sending the request. The bridge checks the instance ID again at shutdown. |
| `POST /clear` | CLI | Empties the log, takes a new epoch, sends `reset` to every page, revokes all local file URLs and deletes inline GeoJSON files. A GeoPackage still in preparation cannot add layers after the clear. |
| `GET/HEAD /files/<uuid>/<name>` | page | A local file registered by a `path` arg. Range support for GeoParquet. HEAD returns headers without reading the file body. A file deleted after it was registered answers 404. |

Stdout lines that the launcher and tests read: `bridge: <url>`, `page: <url>?k=<key>`, `SOCKET <path>`, `BRIDGE down <why>`.

## Ops

| Op | Logged | Notes |
|---|---|---|
| `add_graphic`, `add_layer`, `update_layer`, `remove_layer`, `reorder_layer`, `clear_graphics`, `set_basemap` | yes | `set_basemap` also takes a portal basemap item id. `add_layer` `feature` uses `Layer.fromArcGISServerUrl` (a FeatureServer root becomes a group layer). |
| `graphics` | yes | GeoJSON (or decoded GeoPackage tables) as client-side layers (`addGraphics` in `web/map-commands.js`). One geometry type: FeatureLayer with legend and popups. Mixed: GraphicsLayer. |
| `geopackage` | as `graphics` | URL downloads stream to a temporary file, up to 64 MiB. The bridge decodes the file in an isolated child with read-only SQLite and logs it as a `graphics` op with inline tables. |
| `run_js` | yes, except with `readOnly: true` | `{code, readOnly?, timeoutMs?}`. The page runs `code` as the body of an async function with `view`, `map`, `layerId` and `signal` (`ops.run_js` in `web/app.js`) and answers `{value?, console?}`. Page deadline 30 s (1 to 60 s), counted from arrival, so code that waited past it in the page's queue does not start; bridge deadline 65 s. A replay captures no console. A `run_js` that no page answered froze its page: it leaves the log, unlike other timed-out commands. A live command carries `expiresAt` (the bridge deadline); the page caps the code's deadline 2 s before it. A page that connects while a `run_js` is pending does not get it in its replay. See [run-js.md](run-js.md). |
| `go_to`, `screenshot`, `extent`, `zoom`, `save_webmap` | no | Read the map or move the view. `go_to {location}` geocodes. Web map saves reject layers served by the temporary bridge file endpoint before creating the portal item. |
| `get_basemap`, `list_basemaps` | no | The current basemap; the basemaps usable now (styles and the portal gallery only after `login`). |
| `login` | no | Carries a token. The bridge keeps the most recently dispatched successful login in memory and replays it first to each new page. |
| `reset` | n/a | Sent by the bridge. Removes all layers and restores the start basemap. |

The bridge names each logged layer `L<n>` (`L<n>-<i>` for a multi-table `graphics`), so ids match on every page.
Command ids are assigned after preparation finishes, in delivery order, so overlapping GeoPackage loads cannot make reconnects replay an already-applied command.
Inline `add_layer` GeoJSON (`data`) is written to a file in the data folder; the log holds the path.
A screenshot's data URL is written to a PNG in the data folder; the answer holds the path.
`save_webmap` requires a page that confirmed the current login and every retained map change. A failed or skipped change disqualifies that page until it successfully replays the change or the bridge drops it from the log. The bridge drops a timed-out change once every open page failed it and none ever applied it. The add of a layer that was removed later, and a basemap that was replaced, need no confirmation, since their file or URL may be gone. A logged `reorder_layer` keeps the resulting `order`, so a replay without an absent layer gives the same order (if `run_js` added a layer without a log id, only the index is kept, and an add before that reorder still needs confirmation). `remove_layer` with the id of an add that no open page could load drops that add from the log. A replayed change to a layer that is not there counts as applied. A save that expires in the queue never starts. The bridge never retries a save on another page because the portal item may already exist.
`save-webmap` saves a WebMap with only the basemap, then writes each layer's `toJSON()` into the item data (most SDK 6.0 layers have no `clone()`). Local feature collections keep their layer filters when saved. Layer updates validate all requested property names before applying any changes.

## Security

- TCP accepts only `Host: 127.0.0.1:<bound port>`, no foreign `Origin` (DNS rebinding, cross-site POST) and no `Sec-Fetch-Site` other than `same-origin` or `none`, except for the page files (an `<img>` or `<iframe>` on another site sends no `Origin`, and would otherwise count as a map page that never answers; a link to the map must still open).
- Over TCP every route except the page files, `/api/start`, `/api/info` and `/files/<uuid>` needs the bridge key, as `?k=` (the page sends it from its own URL; `EventSource` cannot send headers) or `x-map-pane-token`. `/events` carries the login token and `/cmd` runs code, so another local account must not reach them. The key is `MAP_PANE_TOKEN`, else 16 random bytes. `/files/<uuid>` stays open: its random name is learned only through a keyed route.
- The key stays off command lines, which other accounts can read: the launcher gives the pane its URL in `MAP_PANE_URL`, `--browser` opens a one-time link, and `--split` and `--tab` pass `MAP_PANE_TOKEN` in a mode 0600 file that the new launcher deletes. The bridge gives the key only to a connection that its own user opened (`/proc/net/tcp` on Linux, `lsof` on macOS). Windows does not check this, so there another account could use the link before the browser does.
- The Unix socket skips all these checks: only its owner can connect (mode 0600).
- File URLs use random UUID keys. Only files registered by a command are served.
- The `login` token stays in page and bridge memory, never in the log or on disk. The CLI pins the selected socket before authentication. Credential POSTs reject redirects. The bridge sends the last successful login to new pages, pages that joined during sign-in and reconnecting pages that missed it, so a logged basemap style or portal layer replays. A replayed login whose token expires within 2 minutes is renewed by the page (refresh token) before the log runs. Login fails if the token has expired and renewal fails. A scheduled renewal that fails (network down after sleep) is tried again every 60 s. Portal item lookups use the signed-in portal.
- `login --arcctl` reads arcctl's `config.json` (owner-only, else refused) and never writes it. It renews an expiring token in memory, sends the token only to the session's own portal (a different `--portal-url` is refused) and in form bodies only, and asks `community/self` for the user name. It shares arcctl's refresh token: ArcGIS does not rotate it unless asked, and arcctl does not ask. map-pane never gives a token to arcctl.
- `run_js` is not a sandbox: the code runs as the page and can read the `login` token and call any server (the page sets no Content-Security-Policy). The page cuts the registered tokens and the API key from the answer and the console lines, which stops accidental leaks only. Text the agent reads (attributes, item titles) can carry instructions, so a signed-in map with untrusted data is the risk case. Logged `run_js` code runs again on each replay.

## Persistence

The log and the view live in bridge memory: a new bridge starts with an empty map.
Inline data and screenshots live in a temp folder that is deleted on exit.

## Panes

- **Kitty pane** (`pane/pane.mjs`, `pane/lib.mjs`): CDP over `--remote-debugging-pipe` (a port would be open to every local account), screencast frames as Kitty graphics (`q=2`), SGR pixel mouse and keys mapped to `Input.dispatch*`. Acks a frame in the `stdout.write` callback. `quit()` restores the terminal and removes Chrome and its profile on every exit path.
- It opens the page with `?embedded=1`, which hides the connection badge.

## Page version

The bridge hashes all page files into `__PAGE_VERSION__` (in `app.js`) and sends it as `event: version` on each connect.
A page with another version reloads itself, so an open page never runs old code against a new bridge.

## Accepted limits (`shortcut:` comments)

- `--close` closes tabs only in Google Chrome (macOS, `bin/map-pane`). On Windows it stops the bridge; the tab stays open.
- Windows: no `--split`, and the pane (Kitty graphics) is untested; a hard-killed bridge leaves a stale `command-<pid>.pipe` that the CLI deletes when its pipe is gone. The CLI does not check who owns the pipe: on a shared machine another user could reuse the name a killed bridge left.
- The page URL holds the bridge key, so it is in the browser's history. Another local user who can read your browser profile can use it.
- The log only grows.
- GeoPackage tables go into the log as inline data.
- GeoPackage: vector simple features only.
