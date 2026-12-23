# tor-uploader — Implementation Plan

Status: proposed · Companion to [designs.md](designs.md) · Runtime: Node.js >= 20, ESM, zero runtime
dependencies · Build: esbuild (devDependency) + Node.js SEA (`--build-sea`)

## 1. Delivery Order

Tasks are ordered so the codebase stays runnable (`node --check`, `npm test`) after each step.

| # | Task | Files | Depends on |
|---|---|---|---|
| 1 | Scaffold package | `package.json`, `.gitignore` | — |
| 2 | Config module + tests | `src/config.js`, `test/config.test.js` | 1 |
| 3 | Uploader module + tests | `src/uploader.js`, `test/uploader.test.js` | 1 |
| 4 | Archiver module + tests | `src/archiver.js`, `test/archiver.test.js` | 1 |
| 5 | Watcher module + tests | `src/watcher.js`, `test/watcher.test.js` | 3, 4 |
| 6 | CLI entry | `bin/tor-uploader.js` | 2, 5 |
| 7 | SEA build pipeline | `sea-config.json`, build scripts | 6 |
| 8 | Manual smoke test (dev entry + SEA binary) | — | 6, 7 |
| 9 | Systemd user service sample | `deploy/tor-uploader.service` | — |

### 1.1 Testing and commit policy

- **Every task ships with comprehensive unit tests** written and passing in the same change. A task
  is not "done" until `npm test` is green with its tests included.
- **No commits until the full suite passes.** Do not commit any change while any test fails; fix
  forward or revert. Commit messages follow conventional-commit style (`feat:`, `test:`, `docs:`,
  `chore:`) and explain the why (per `AGENTS.md`).
- **Testability by design:** logic lives in pure functions and small named exports
  (`buildRpcUrl`, `basicAuthHeader`, `isTorrentFile`); I/O boundaries are injected (uploader,
  loggers, directories). No hidden module-level mutable state. See designs.md §15.1.
- Task 1 initializes the git repository (`git init`) so the commit policy applies from the first
  change onward.

## 2. Task Details

### Task 1 — Scaffold package

`package.json`:

```json
{
  "name": "tor-uploader",
  "version": "0.1.0",
  "type": "module",
  "bin": { "tor-uploader": "./bin/tor-uploader.js" },
  "engines": { "node": ">=20" },
  "scripts": {
    "start": "node bin/tor-uploader.js",
    "test": "node --test test/",
    "build:bundle": "esbuild bin/tor-uploader.js --bundle --format=esm --platform=node --target=node20 --outfile=dist/bundle.mjs",
    "build": "npm run build:bundle && node --build-sea sea-config.json"
  },
  "devDependencies": { "esbuild": "^0.27.0" },
  "license": "MIT"
}
```

- No `dependencies` — runtime stays zero-dependency (AGENTS.md). `esbuild` is a **devDependency**
  used only by `npm run build` (SEA bundling, designs.md §13); it has no runtime footprint.
- `.gitignore`: `node_modules/`, `dist/`.
- Create empty `src/`, `test/`, `bin/`, `docs/` dirs.

**Acceptance:** `npm install` succeeds; `npm test` runs (zero tests is fine at this stage);
`node --check` passes on any file added later.

### Task 2 — Config module (`src/config.js`)

Exports:

- `USAGE` — string constant: synopsis, all options with env var names, one example invocation
  (e.g. `tor-uploader -w /watch -a /archive --host 192.168.1.55 --port 9091`).
- `buildRpcUrl({ scheme, host, port, path })` → `URL` — pure function; wraps bare IPv6 literals in
  `[...]`; throws on invalid input. Directly unit-testable.
- `resolveConfig(argv, env = process.env)` → config object or `null` (when `--help` was printed).

Config object shape:

```js
{
  watchDir: string,        // absolute or relative path, used as given
  archiveDir: string,
  rpc: {
    url: URL,              // constructed: {scheme}://{host}:{port}{path}
    user: string | null,   // basic-auth username (null when not supplied)
    pass: string | null,   // basic-auth password (null when not supplied)
  },
  pollMinutes: number,     // default 10
}
```

Implementation notes:

- Use `parseArgs` from `node:util` with options:
  `watch/-w`, `archive/-a`, `host`, `port`, `scheme`, `path`, `user`, `pass`, `poll/-p`
  (all `type: 'string'`), `help/-h` (`type: 'boolean'`).
- Precedence: `values.X ?? env.TOR_X` for each setting
  (`TOR_WATCH_DIR`, `TOR_ARCHIVE_DIR`, `TOR_RPC_HOST`, `TOR_RPC_PORT`, `TOR_RPC_SCHEME`,
  `TOR_RPC_PATH`, `TOR_RPC_USER`, `TOR_RPC_PASS`, `TOR_POLL_MINUTES`).
- `--help`: write `USAGE` to stdout, set `process.exitCode = 0`, return `null`.
- Collect **all** missing required options into one error message (list flag + env var for each),
  throw `Error` — the CLI entry maps throws to stderr + exit `2`.
- Validation:
  - `--scheme`: default `http`; must be `http` or `https`.
  - `--port`: required; `Number()` must be an integer in `1–65535`.
  - `--host`: required, non-empty; if it contains `:` (bare IPv6 literal), wrap in `[...]` when
    building the URL.
  - `--path`: default `/transmission/rpc`; must start with `/`.
  - `--user`/`--pass`: both or neither (exactly one → error).
  - `--poll`: default `10`; must be finite and `> 0`.
- URL construction: delegated to `buildRpcUrl` — `new URL(\`${scheme}://${hostPart}:${port}${path}\`)`
  inside try/catch; a parse failure throws a clear error.
- Keep the module pure (no `process.exit`, no fs access) so tests are trivial.

**Tests (`test/config.test.js`):**

- `buildRpcUrl` (pure, direct): defaults (`--host 192.168.1.55 --port 9091` →
  `http://192.168.1.55:9091/transmission/rpc`); custom `scheme: 'https'`, `path: '/rpc'`;
  IPv6 host `::1` → `http://[::1]:9091/transmission/rpc`; invalid port/scheme → throws.
- CLI flag wins over env var; env var used when flag absent.
- Missing required (`--host`, `--port`) → error message names all missing options.
- Invalid scheme (`ftp`) → throws; invalid port (`0`, `70000`, `abc`) → throws.
- `--user` without `--pass` (and vice versa) → throws.
- Invalid poll (`0`, `-5`, `abc`) → throws.
- `--help` → returns `null`, writes usage to stdout (assert return value; keep it simple).

### Task 3 — Uploader module (`src/uploader.js`)

Exports:

- `basicAuthHeader(user, pass)` → string — pure function returning the `Authorization` header
  value (`Basic <base64(user:pass)>`). Directly unit-testable.
- `class TransmissionUploader` with:

- `constructor({ url, user, pass })` — `url` is the constructed `URL` from config; stores
  credentials; `#sessionId = null` private field.
- `async addTorrent(metainfo: Buffer)` → resolves with the `torrent-added`/`torrent_added` object;
  rejects with `Error` describing HTTP status + server `what`/body snippet.

Internal helpers (module-private functions):

- `#post(body: string)` → `Promise<IncomingMessage>` — single HTTP POST via `node:http`/`node:https`
  (chosen by `url.protocol`), with headers: `Content-Type`, `Content-Length`, cached
  `X-Transmission-Session-Id` (when present), and `Authorization: Basic …` when credentials were
  supplied (via `basicAuthHeader`). Collects the response body into
  `res.rawBody` and resolves on `end`; rejects on request/response error. Applies
  `req.setTimeout(60_000)` → destroy with a timeout error.
- `readJson(res)` → parses `res.rawBody`; rejects with a non-JSON error including status + snippet.
- `pickAdded(data)` → `data.arguments['torrent-added'] ?? data.arguments['torrent_added']`.
- `describeError(data)` → `data.what` if present, else JSON snippet (≤ 300 chars).

`addTorrent` flow:

1. Build body `{ method: 'torrent-add', arguments: { metainfo: base64 } }`.
2. POST. If status `409`: cache `x-transmission-session-id` response header, POST again.
3. Parse JSON. If `result === 'success'` → return `pickAdded(data)`.
4. Otherwise build the alternate body with `method: 'torrent_add'`, repeat steps 2–3.
5. If the alternate also fails → throw with the alternate response's status + description.

**Tests (`test/uploader.test.js`)** — real `node:http` server on port `0`:

- Helper `startServer(handler)` → listens on `127.0.0.1:0`, returns server; close in `after`.
- `basicAuthHeader` (pure, direct): `basicAuthHeader('admin', 'secret')` →
  `Basic YWRtaW46c2VjcmV0`; special characters round-trip.
- Case A (happy path + 409): first request gets 409 + `X-Transmission-Session-Id: test-id`;
  second request carries the header → 200 `{ result: 'success', arguments: { 'torrent-added':
  { id: 1, name: 'demo' } } }`. Assert resolved name, that two requests arrived, and that the
  second carried the session header and the correct base64 metainfo.
- Case B (method fallback): server answers `torrent-add` with `{ result: 'error', what:
  'unrecognized method' }` and `torrent_add` with success. Assert success and that both method
  names were received.
- Case C (auth): construct with `{ url, user: 'admin', pass: 'secret' }` → server asserts the
  `Authorization` header equals `Basic YWRtaW46c2VjcmV0`; without credentials the header is absent.
- Case D (failure): server always returns 500 with non-JSON body → `addTorrent` rejects with a
  message containing the status.

### Task 4 — Archiver module (`src/archiver.js`)

Exports: `async archiveFile(filePath, archiveDir)` → final path string.

Flow:

1. `fs.mkdir(archiveDir, { recursive: true })`.
2. `dest = path.join(archiveDir, path.basename(filePath))`.
3. If `dest` exists, compute `uniquePath`: try `name.1.ext`, `name.2.ext`, … until free.
4. `fs.rename(filePath, finalDest)`; on `EXDEV` → `fs.copyFile` + `fs.unlink`.
5. Return `finalDest`.

Private helper `exists(p)` via `fs.access` in try/catch.

**Tests (`test/archiver.test.js`)** — `fs.mkdtemp` under `os.tmpdir()`, cleaned up in `after`:

- File is moved (source gone, dest exists with same content).
- Archive dir auto-created when missing.
- Collision: pre-create `demo.torrent` in archive → result is `demo.1.torrent`, original file
  untouched.

### Task 5 — Watcher module (`src/watcher.js`)

Exports:

- `isTorrentFile(name)` → boolean — pure function; case-insensitive `.torrent` extension match.
  Directly unit-testable.
- `startWatcher(opts)` → `{ stop() }`.

`opts`: `{ watchDir, archiveDir, uploader, pollMinutes, log = console.log, logError = console.error }`.
The `uploader` is injected (any object with `addTorrent(buffer)`) — this is the test seam.

Constants: `DEBOUNCE_MS = 1000`.

Internal state: `inFlight = new Set()` (absolute paths), `queue = Promise.resolve()` (serialization
chain), `debounceTimer`, `watcher`, `pollTimer`.

Internal functions:

- `processFile(file)` — add abs path to `inFlight`; `fs.readFile`; `uploader.addTorrent(bytes)`;
  `archiveFile(abs, archiveDir)`; log success line (timestamp, basename, dest, torrent name).
  Catch → `logError` (file stays for retry). `finally` → remove from `inFlight`.
- `enqueue(file)` — `queue = queue.then(() => processFile(file)).catch(() => {})`.
- `scan()` — `fs.readdir(watchDir)`; on error `logError` and return; for each entry where
  `isTorrentFile(name)` is true and the path is not in `inFlight` → `enqueue`.

Setup:

1. `fs.watch(watchDir, handler)` in try/catch; handler resets a 1 s debounce timer → `scan`.
   Attach `watcher.on('error', …)` → `logError`. On construction failure → `logError`, continue.
2. `pollTimer = setInterval(scan, pollMinutes * 60_000)`.
3. Call `scan()` once (initial sweep).

`stop()` — clear debounce timer, clear interval, `watcher?.close()`.

**Tests (`test/watcher.test.js`)** — temp watch/archive dirs, fake uploader:

- Fake uploader: `{ calls: [], addTorrent(buf) { calls.push(buf); return Promise.resolve({ name: 'x' }) } }`
  (or a deferred promise for failure cases).
- Helper `waitFor(predicate, { timeout = 5000, interval = 25 })` — bounded polling that rejects on
  timeout (fails loudly, never hangs; not an arbitrary sleep).
- `isTorrentFile` (pure, direct): `demo.torrent` → true; `DEMO.TORRENT` → true; `notes.txt`,
  `demo.torrents`, `demo` → false.
- Case A (event/poll pickup): write `demo.torrent` into watch dir; `waitFor` archive dir to contain
  it; assert fake uploader received the exact bytes. Use `pollMinutes: 0.002` (~120 ms) so the test
  does not depend on inotify timing.
- Case B (ignore non-torrent): write `notes.txt` → after a poll cycle it is untouched.
- Case C (failure retry): uploader rejects first call, succeeds second → file eventually archived;
  uploader called twice.
- Case D (stop): `stop()` then write a file → after > 2 poll cycles the file is still in the watch
  dir and uploader was not called for it.
- All cases: `after` hook stops the watcher and removes temp dirs.

### Task 6 — CLI entry (`bin/tor-uploader.js`)

```
#!/usr/bin/env node
```

Flow:

1. `resolveConfig(process.argv.slice(2))` in try/catch → on throw: `error: <message>` to stderr,
   `process.exitCode = 2`, return. If `null` (help) → return.
2. `existsSync(config.watchDir)` → else stderr + exit `2`.
3. Construct `TransmissionUploader(config.rpc)`.
4. `startWatcher({ watchDir, archiveDir, uploader, pollMinutes })`.
5. Print startup banner to stdout: watch dir, constructed RPC URL, archive dir, poll interval.
6. `process.once('SIGINT' | 'SIGTERM', …)` → `watcher.stop()`, `process.exitCode = 0`.

No `process.exit()` anywhere; the persistent `fs.watch` handle keeps the process alive, and signal
handlers release it for a clean exit.

**Acceptance:** `node bin/tor-uploader.js --help` prints usage, exit 0; missing args → exit 2 with
stderr message; `node --check bin/tor-uploader.js` passes.

### Task 7 — SEA build pipeline

Produces the single deployment executable `dist/tor-uploader` (designs.md §13).

Files and commands:

1. `sea-config.json` (repo root, paths relative to cwd):

   ```json
   {
     "main": "dist/bundle.mjs",
     "mainFormat": "module",
     "output": "dist/tor-uploader",
     "disableExperimentalSEAWarning": true
   }
   ```

2. `npm run build` runs (scripts already defined in Task 1):
   - `esbuild bin/tor-uploader.js --bundle --format=esm --platform=node --target=node20
     --outfile=dist/bundle.mjs` — inlines all `src/` modules into one ESM file.
   - `node --build-sea sea-config.json` — copies the running Node binary, generates the prep blob,
     injects it, writes the final executable. One step; no postject.

Build-machine requirements (verified on Node v26.13.1):

- `--build-sea` requires **Node >= 25.5** (added in v25.5.0; not backported to 22.x/24.x).
- `mainFormat: "module"` (ESM entry) is supported on Node 26 — verified end-to-end.
- The binary embeds the build machine's Node runtime and is **platform-specific** (no
  cross-compilation): build on each target OS/arch, or in per-platform CI jobs.
- Fallback for Node 20–24 build machines (documented, not primary): bundle with `--format=cjs`,
  then `node --experimental-sea-config sea-config.json` + `npx postject dist/tor-uploader
  NODE_SEA_BLOB sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`.
- On macOS, ad-hoc sign after building: `codesign --sign - dist/tor-uploader`.

**Acceptance:**

- `npm run build` exits 0 and produces `dist/tor-uploader` (ELF executable, ~59 MB).
- `./dist/tor-uploader --help` prints usage, exit 0 — the binary runs without any Node.js install
  on PATH being relevant to it (it carries its own runtime).
- `./dist/tor-uploader` with no args → exit 2, same stderr message as the dev entry.
- `dist/bundle.mjs` contains no `require()`/`import` of external files (all modules inlined).

### Task 8 — Manual smoke test

1. `mkdir -p /tmp/tor-watch /tmp/tor-archive`
2. Start a stub RPC server (one-liner `node -e` http server that answers 409 once, then success)
   on `127.0.0.1:19091` at path `/transmission/rpc`.
3. Dev entry:
   `node bin/tor-uploader.js -w /tmp/tor-watch -a /tmp/tor-archive --host 127.0.0.1 --port 19091`
4. `cp some.torrent /tmp/tor-watch/` → observe stdout success line, file appears in archive.
5. Ctrl-C → clean exit.
6. SEA binary: `npm run build`, then repeat steps 3–5 with `./dist/tor-uploader`.
7. Auth path: restart stub requiring basic auth; run with `--user admin --pass secret` (or
   `TOR_RPC_USER`/`TOR_RPC_PASS` env) → upload succeeds.
8. Optional: run against a real Transmission daemon (`rpc-authentication-required` off) to verify
   the 409 flow and `torrent-add` against the real server.

### Task 9 — Systemd user service sample

Ships `deploy/tor-uploader.service` — a sample **user-level** systemd unit (designs.md §14). No
code dependencies; can be done at any point.

File content: exactly the unit shown in designs.md §14.2 (`Type=exec`, `%h` paths, optional
`EnvironmentFile=-%h/.config/tor-uploader/env`, `Restart=on-failure`, start limits,
`WantedBy=default.target`), with the install/usage instructions in a header comment.

Install flow documented in the file header (and README-able):

1. `npm run build` → `dist/tor-uploader`.
2. `mkdir -p ~/.config/systemd/user && cp deploy/tor-uploader.service ~/.config/systemd/user/`.
3. Edit `ExecStart` paths/host/port (example values); optionally create
   `~/.config/tor-uploader/env` (chmod 600) with `TOR_RPC_USER`/`TOR_RPC_PASS`.
4. `systemctl --user daemon-reload`
5. `systemctl --user enable --now tor-uploader.service`
6. `loginctl enable-linger $USER` — **required**, otherwise the service dies at logout.
7. Verify: `journalctl --user -u tor-uploader.service -f`.

**Acceptance:**

- `systemd-analyze verify deploy/tor-uploader.service` prints nothing (valid unit syntax).
- On a machine with systemd user manager: copy + edit + enable → `systemctl --user status
  tor-uploader.service` shows `active (running)`; dropping a `.torrent` into the watch folder
  produces a journal log line.
- The unit file contains no hardcoded password (credentials only via the optional env file).

## 3. Verification Checklist

- [ ] `node --check` passes on every file in `bin/` and `src/`.
- [ ] `npm test` — all suites green, no hangs, no arbitrary sleeps.
- [ ] Every task's tests were written and passing before its commit; no commit exists with a
      failing suite (`git log` + `npm test` at each commit).
- [ ] Pure helpers have direct unit tests: `buildRpcUrl`, `basicAuthHeader`, `isTorrentFile`.
- [ ] `node bin/tor-uploader.js --help` → exit 0, usage on stdout.
- [ ] `node bin/tor-uploader.js` (no args) → exit 2, stderr lists all missing options.
- [ ] `node bin/tor-uploader.js -w /nonexistent -a /tmp/x --host h --port 9091` → exit 2.
- [ ] `node bin/tor-uploader.js -w /tmp/w -a /tmp/a --host h --port 99999` → exit 2 (bad port).
- [ ] Smoke test (Task 8) end-to-end with stub server, for both dev entry and SEA binary.
- [ ] `npm run build` → `dist/tor-uploader` runs standalone (`--help`, exit 0).
- [ ] `systemd-analyze verify deploy/tor-uploader.service` prints nothing.
- [ ] `grep -r "from '" src bin | grep -v node:` → empty (runtime built-ins only, `node:` prefix;
      esbuild is a build-time CLI, never imported by runtime code).
- [ ] `package.json` has no `dependencies`; `devDependencies` contains only `esbuild`.

## 4. Risks and Mitigations

| Risk | Mitigation |
|---|---|
| Target is not a Transmission RPC endpoint | Assumption documented in designs.md §16; `--path` covers reverse-proxy setups; uploader isolated in one module so the transport can be swapped without touching watcher/archiver |
| Partial file read during copy | 1 s debounce; small file sizes make this sufficient |
| inotify events missed (network FS, inotify limits) | 10-minute polling failsafe + initial sweep |
| Old vs. new RPC method naming | `torrent-add` → `torrent_add` automatic fallback |
| Cross-filesystem archive | EXDEV → copy + unlink fallback |
| Duplicate archive names | `.1`, `.2`, … suffixing, never overwrite |
| Hung RPC server blocks queue | 60 s per-request timeout; failure leaves file for retry |
| SEA binary is platform-specific | Build on (or in CI for) each target platform; no cross-compilation |
| SEA is Stability 1.1 ("active development") | Pin Node version in CI; re-test SEA build on every major Node upgrade |
| `--build-sea` missing on Node 20–24 build machines | Documented classic fallback (`--experimental-sea-config` + postject); primary flow requires Node >= 25.5 |
| Password visible in `ps`/shell history when passed as flag | Prefer `TOR_RPC_PASS` env var; documented in designs.md §5.3 |

## 5. Out of Scope (explicitly deferred)

- Multi-server / multi-profile support.
- Per-torrent RPC arguments (labels, download dir, paused).
- Retry backoff tuning, dead-letter folder, metrics.
- systemd/Docker packaging beyond the shipped user-service sample (Task 9).
- Cross-platform SEA builds in a single command (per-platform CI jobs instead).
- TypeScript, publishing to npm.
