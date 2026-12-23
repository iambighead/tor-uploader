# tor-uploader — Detailed Design

Status: proposed · Scope: v0.1 · Runtime: Node.js latest LTS (>= 20), JavaScript (ESM), zero runtime
npm dependencies · Deployment: single-file SEA executable

## 1. Overview

`tor-uploader` is a long-running CLI tool that watches a folder for `.torrent` files, uploads each
file to a Transmission BitTorrent server through its JSON-RPC API, and moves successfully uploaded
files into an archive folder.

All configuration is supplied via CLI flags or environment variables. There is no config file.

## 2. Goals and Non-Goals

### Goals

- Event-based folder watching (inotify via `fs.watch`) with a 10-minute polling failsafe for missed
  or non-firing events.
- Upload `.torrent` files to a Transmission server using the documented RPC protocol.
- Archive (move) each torrent file to a separate folder only after a successful upload.
- Configuration exclusively through CLI parameters and environment variables.
- Zero third-party npm packages at runtime; Node.js built-ins only (per `AGENTS.md`).
- A build process that produces a single SEA (Single Executable Application) file for deployment —
  one binary that runs on the target machine without a Node.js installation.
- A sample user-level systemd service file for deployment (§14).

### Non-Goals

- Magnet links or remote URLs (local `.torrent` files only).
- Per-torrent RPC options (download dir, labels, paused, peer limit) — server defaults are used.
- A state database or journal — the filesystem (watch vs. archive folder) is the state.
- Service management beyond the shipped sample: Docker images, pm2/system templates, or automated
  installers are out of scope — the tool is a foreground process; the sample user-level systemd
  unit (§14) is the supported deployment path.
- Windows support beyond what `fs.watch` provides (target platform is Linux).

## 3. Constraints and Conventions (from AGENTS.md)

| Constraint | Consequence for this design |
|---|---|
| Node.js latest LTS, JavaScript, ESM | `"type": "module"`, `import`/`export` only, `node:` import prefix |
| Standard layout, folder depth <= 3 | `bin/` entry, `src/` core logic, `test/` tests, `docs/` docs |
| Minimize third-party packages | Zero runtime dependencies; `node:fs`, `node:http`, `node:https`, `node:util`, `node:path`. Build-time only: esbuild as a `devDependency` for SEA bundling (§13) |
| CLI hygiene | `#!/usr/bin/env node`, `process.exitCode` (no abrupt `process.exit()`), errors to stderr, results to stdout |
| Testing | `node:test` + `node:assert/strict`, deterministic waits, no arbitrary sleeps |

## 4. Architecture

### 4.1 Components

```
                 ┌────────────────────────────────────────────────┐
                 │              bin/tor-uploader.js               │
                 │  parse argv → resolveConfig → wire modules     │
                 │  signal handling, startup validation           │
                 └────────┬─────────────────────────────┬─────────┘
                          │                             │
                ┌─────────▼──────────┐        ┌─────────▼──────────┐
                │    src/config.js   │        │    src/watcher.js  │
                │  flags + env vars  │        │  fs.watch + poll   │
                │  validation        │        │  scan + queue      │
                └────────────────────┘        └─────────┬──────────┘
                                                        │ file paths (serialized)
                                              ┌─────────▼──────────┐
                                              │   src/uploader.js  │──HTTP POST──▶ Transmission RPC
                                              └─────────┬──────────┘
                                                        │ success
                                              ┌─────────▼──────────┐
                                              │   src/archiver.js  │──rename──▶ archive folder
                                              └────────────────────┘
```

| Module | Responsibility |
|---|---|
| `bin/tor-uploader.js` | Executable entry: shebang, config resolution, startup checks, wiring, SIGINT/SIGTERM handling |
| `src/config.js` | Parse CLI flags + env vars, validate, return a frozen config object; print usage on `--help` |
| `src/watcher.js` | Directory watching (events + polling failsafe), initial sweep, dedupe, serialized processing queue |
| `src/uploader.js` | Transmission RPC client: JSON POST, 409 session-id challenge, method-name fallback, basic auth |
| `src/archiver.js` | Move uploaded file into archive folder with collision-safe naming and cross-device fallback |

### 4.2 Data flow

1. **Startup** — resolve and validate config; verify the watch folder exists; start the watcher,
   which performs an initial sweep of the folder.
2. **Detection** — `fs.watch` events (debounced 1 s) and the 10-minute poll timer both trigger a
   directory scan.
3. **Filtering** — scan picks entries ending in `.torrent` (case-insensitive) that are not already
   in flight.
4. **Upload** — each candidate is enqueued; the queue processes one file at a time: read file bytes
   → RPC `torrent-add` with base64 `metainfo` → handle 409 challenge → confirm `result: success`.
5. **Archive** — on success, move the file to the archive folder.
6. **Failure** — log to stderr, leave the file in the watch folder; the next poll retries it.

## 5. Configuration

### 5.1 Inputs

| CLI flag | Env var | Required | Default | Description |
|---|---|---|---|---|
| `-w, --watch <dir>` | `TOR_WATCH_DIR` | yes | — | Folder to watch for `.torrent` files |
| `-a, --archive <dir>` | `TOR_ARCHIVE_DIR` | yes | — | Folder to move uploaded files into |
| `--host <host>` | `TOR_RPC_HOST` | yes | — | Transmission server hostname or IP, e.g. `192.168.1.55` |
| `--port <port>` | `TOR_RPC_PORT` | yes | — | Transmission RPC port, e.g. `9091` |
| `--scheme <scheme>` | `TOR_RPC_SCHEME` | no | `http` | `http` or `https` |
| `--path <path>` | `TOR_RPC_PATH` | no | `/transmission/rpc` | RPC endpoint path (override for reverse-proxy setups) |
| `--user <user>` | `TOR_RPC_USER` | no | — | RPC basic-auth username (send with `--pass`) |
| `--pass <pass>` | `TOR_RPC_PASS` | no | — | RPC basic-auth password (send with `--user`) |
| `-p, --poll <minutes>` | `TOR_POLL_MINUTES` | no | `10` | Polling failsafe interval in minutes |
| `-h, --help` | — | no | — | Print usage and exit 0 |

Precedence: **CLI flag > environment variable**. No config file is read.

The full RPC URL is constructed by the program as
`{scheme}://{host}:{port}{path}` — e.g. `--host 192.168.1.55 --port 9091` yields
`http://192.168.1.55:9091/transmission/rpc`. Users never pass a full URL.

### 5.2 Validation rules

- Missing required input → error on stderr listing every missing option, exit code `2`.
- `--scheme` must be `http` or `https`, otherwise exit `2`.
- `--port` must be an integer in `1–65535`, otherwise exit `2`.
- `--host` must be non-empty; a bare IPv6 literal (contains `:`) is wrapped in `[...]` when the URL
  is constructed.
- `--user` and `--pass` must be supplied together (exactly one → error, exit `2`).
- `--poll` must be a positive finite number, otherwise exit `2`.
- Watch folder must exist at startup (created on demand is rejected as a typo guard), exit `2`.
- Archive folder is created on demand (`mkdir -p`) at first archive.

### 5.3 RPC authentication

Transmission daemons commonly require RPC authentication (`rpc-authentication-required`). When
`--user`/`--pass` (or their env vars) are supplied, the uploader sends them as an HTTP
`Authorization: Basic …` header. When omitted, no auth header is sent.

Security note: a password passed as a CLI flag is visible in `ps` output and shell history — prefer
`TOR_RPC_PASS` via the environment (or a secrets manager) for production deployments.

## 6. Folder Watching

### 6.1 Event-based primary path

- `fs.watch(watchDir)` — on Linux this is backed by inotify, giving event-based (not polling)
  notification of directory changes.
- **Debounce (1 s):** a file being copied into the folder fires events before the write completes.
  Each event resets a 1 s timer; the scan runs after activity settles. `.torrent` files are small
  metadata files, so 1 s is sufficient for any realistic copy.
- The watcher is non-recursive (the watch folder is flat by design).

### 6.2 Polling failsafe

- `setInterval(scan, pollMinutes * 60_000)` — default 10 minutes, configurable via `--poll`.
- The poll performs the same full-directory scan as the event path, so it recovers from:
  - missed or coalesced inotify events,
  - a watcher that errored or was closed by the OS,
  - files that arrived while the process was down (also covered by the initial sweep).
- Both paths are idempotent thanks to the in-flight set (§6.3), so overlap is harmless.

### 6.3 Dedupe and serialization

- **In-flight set:** absolute paths currently being processed are skipped by scans, preventing the
  same file from being uploaded twice while an upload is running.
- **Serialized queue:** uploads run one at a time (promise chain). This avoids hammering the RPC
  server and keeps log ordering predictable. Torrent counts per folder are small, so throughput is
  not a concern.

### 6.4 Initial sweep

On startup the watcher scans the folder once immediately, so files that arrived while the process
was stopped are picked up without waiting for an event or the first poll.

### 6.5 Watcher failure handling

- `fs.watch` construction failure (e.g. unsupported platform) → log to stderr, continue with
  polling only.
- Watcher `error` events (e.g. watch folder deleted at runtime) → log to stderr; the poll timer
  keeps running and will report the unreadable folder on each cycle.

## 7. Upload — Transmission RPC

### 7.1 Protocol

Grounded in the official Transmission RPC spec (`docs/rpc-spec.md`, transmission/transmission):

- Transport: HTTP(S) `POST` with a JSON body; the RPC server normally answers HTTP 200.
- Request:

  ```json
  {
    "method": "torrent-add",
    "arguments": { "metainfo": "<base64-encoded .torrent content>" }
  }
  ```

- Success: response JSON has `"result": "success"`; `arguments` contains a `torrent-added` object
  (`id`, `name`, `hash_string`).
- Duplicates: adding an existing torrent returns `torrent-duplicate` but `result` is still
  `success` — treated as success, which makes retries idempotent.

### 7.2 CSRF session-id challenge

Most RPC servers require an `X-Transmission-Session-Id` header. The first request (or a request
after token expiry) receives **HTTP 409** with the correct id in the response header. Handling:

1. Send the request without (or with a stale) session id.
2. On 409, read `X-Transmission-Session-Id` from the response headers, cache it on the client.
3. Resend the identical request once with the header.

The cached id is reused for all subsequent uploads until another 409 is seen.

### 7.3 Method-name compatibility

The spec on the current `main` branch names the method `torrent_add` (underscore), while all
historical versions and the vast majority of deployments use `torrent-add` (hyphen). Strategy:

1. Try `torrent-add` first (works on every Transmission version in the wild).
2. If the response is not `result: "success"`, retry once with `torrent_add`.
3. If that also fails, report the error (HTTP status + `what`/body snippet) on stderr.

The fallback costs one extra round trip only in the rare case the first name is rejected, and it
makes the tool work against both old and new servers without configuration.

### 7.4 Request details

- Client: `node:http` / `node:https` chosen from the URL scheme (no `fetch` dependency needed;
  explicit control over headers and the 409 flow).
- Headers: `Content-Type: application/json`, `Content-Length`, cached session id, optional
  `Authorization: Basic …` (§5.3).
- Timeout: 60 s per request (`req.setTimeout`) so a hung server cannot block the queue forever;
  a timeout is treated as an upload failure (§9).
- Body: the raw file bytes read with `fs.readFile`, base64-encoded into `metainfo`.

## 8. Archiving

- `mkdir -p` the archive folder on first use.
- Move with `fs.rename` (atomic, same filesystem).
- **EXDEV fallback:** if watch and archive folders are on different filesystems, `rename` fails
  with `EXDEV`; fall back to `copyFile` + `unlink`.
- **Collision-safe naming:** if the destination name already exists, append `.1`, `.2`, … before
  the extension (`ubuntu-24.04.torrent` → `ubuntu-24.04.1.torrent`) instead of overwriting.
- Archive happens **only after** the RPC reports success.

## 9. Error Handling and Retry Semantics

| Failure | Behavior |
|---|---|
| Missing/invalid config | stderr message + usage, exit `2` at startup |
| Watch folder missing at startup | stderr message, exit `2` |
| Upload failure (network, timeout, RPC error) | stderr log; file stays in watch folder; retried on next poll (≤ 10 min) |
| Archive failure after successful upload | stderr log; file stays in watch folder; next poll re-uploads → server returns `torrent-duplicate` (success) → archive retried |
| File disappears mid-processing (ENOENT) | stderr log; skipped; no retry needed |
| Watch folder deleted at runtime | stderr log per scan; process keeps running (poll keeps reporting) |
| SIGINT / SIGTERM | stop watcher + timer, exit `0` |

Design principle: **the watch folder is the retry queue.** Nothing is deleted until the server has
confirmed the upload, and duplicates are harmless because Transmission treats re-adds as success.

## 10. Logging and Output

- stdout: startup banner (watch dir, RPC URL, archive dir, poll interval) and one line per
  successful upload: timestamp, file name, archive path, torrent name.
- stderr: all errors and diagnostics, timestamped.
- Plain text, no colors, no TTY detection — the tool is typically run under a supervisor and its
  output is collected by the process manager.

## 11. Exit Codes

| Code | Meaning |
|---|---|
| `0` | `--help`, or clean shutdown on signal |
| `1` | reserved (runtime failures are logged and retried, not fatal) |
| `2` | usage/config error (missing options, invalid connection options, missing watch folder) |

## 12. Project Structure

```
tor-uploader/
├── AGENTS.md
├── package.json          # type: module, bin, engines, scripts: start/test/build
├── sea-config.json       # SEA build config (§13)
├── .gitignore            # node_modules/, dist/
├── bin/
│   └── tor-uploader.js   # CLI entry (shebang)
├── src/
│   ├── config.js         # resolveConfig(argv, env) → { watchDir, archiveDir, rpc, pollMinutes }
│   ├── watcher.js        # startWatcher(opts) → { stop() }
│   ├── uploader.js       # TransmissionUploader class
│   └── archiver.js       # archiveFile(filePath, archiveDir)
├── test/
│   ├── config.test.js
│   ├── uploader.test.js
│   ├── archiver.test.js
│   └── watcher.test.js
├── dist/                 # build output (gitignored): bundle.mjs, tor-uploader (SEA binary)
├── deploy/
│   └── tor-uploader.service  # sample user-level systemd unit (§14)
└── docs/
    ├── designs.md        # this document
    └── plans.md          # implementation plan
```

Runtime dependencies: none. Dev dependencies: `esbuild` only (build-time bundling for SEA, §13).

## 13. Single Executable Application (SEA) Build

### 13.1 Requirement

The project must support a build process that produces a **single executable file** (Node.js SEA)
for deployment. The target machine runs that binary directly — no Node.js installation, no
`node_modules`, no source tree required.

### 13.2 Build pipeline

```
bin/tor-uploader.js + src/*.js
        │  esbuild --bundle --format=esm --platform=node --target=node20
        ▼
dist/bundle.mjs          (one ESM file, all modules inlined)
        │  node --build-sea sea-config.json
        ▼
dist/tor-uploader        (single executable, ~59 MB, embedded Node runtime)
```

1. **Bundle** — a SEA main script must be a single file. esbuild (devDependency, build-time only)
   inlines `bin/tor-uploader.js` and all `src/` modules into `dist/bundle.mjs` (ESM format).
2. **Inject** — `node --build-sea sea-config.json` copies the running Node binary, generates the
   preparation blob, and injects it in one step. No external tooling (postject is not needed).

`sea-config.json` (paths are relative to the working directory):

```json
{
  "main": "dist/bundle.mjs",
  "mainFormat": "module",
  "output": "dist/tor-uploader",
  "disableExperimentalSEAWarning": true
}
```

npm scripts:

```json
"scripts": {
  "start": "node bin/tor-uploader.js",
  "test": "node --test test/",
  "build:bundle": "esbuild bin/tor-uploader.js --bundle --format=esm --platform=node --target=node20 --outfile=dist/bundle.mjs",
  "build": "npm run build:bundle && node --build-sea sea-config.json"
}
```

### 13.3 Version requirements (verified on Node v26.13.1)

- `--build-sea` was added in **Node v25.5.0** and exists in the Node 26 LTS line; it is **not**
  backported to 22.x/24.x. The build machine must run Node >= 25.5.
- `mainFormat: "module"` (ESM entry point) is supported on Node 26 — verified end-to-end:
  esbuild bundle → `--build-sea` → executable runs.
- The binary embeds the **build machine's** Node runtime. Pin the Node version in CI and treat a
  major Node upgrade as a re-test event (SEA is Stability 1.1, "active development").
- Fallback for Node 20–24 build machines: the classic flow — bundle with `--format=cjs`, then
  `node --experimental-sea-config sea-config.json` + `npx postject <binary> NODE_SEA_BLOB
  sea-prep.blob --sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2`. Documented but
  not the primary path.

### 13.4 Constraints and properties

- **Platform-specific binary:** the SEA embeds the runtime of the build platform (linux-x64 here).
  There is no cross-compilation — build on (or in CI for) each target platform.
- **Size:** ~59 MB (the embedded Node runtime dominates). Acceptable for a deployment artifact.
- **No runtime asset reads:** the app reads no bundled files (all config is CLI/env), so no VFS or
  `assets` config is needed. Runtime code must therefore avoid `import.meta.url`-relative file
  reads and filesystem `import()` — the current design has neither.
- **macOS note:** after building on macOS, ad-hoc sign the binary (`codesign --sign - dist/tor-uploader`).
- **Dev vs. deployed:** `npm start` / `bin/tor-uploader.js` remains the development entry point;
  `dist/tor-uploader` is the deployment artifact. Both run identical code.

## 14. Systemd User Service Deployment

### 14.1 Requirement

The project ships a **sample user-level systemd service file** (`deploy/tor-uploader.service`) so
operators can run the SEA binary as a supervised service under their own user account — no root,
no system-wide unit.

### 14.2 Sample unit file

`deploy/tor-uploader.service` (the `ExecStart` values are examples — edit them for your setup):

```ini
# tor-uploader — user-level systemd service (sample)
#
# Install as the target user:
#   1. Build the binary:            npm run build   (produces dist/tor-uploader)
#   2. Copy the unit:               mkdir -p ~/.config/systemd/user
#                                     cp deploy/tor-uploader.service ~/.config/systemd/user/
#   3. Edit the ExecStart paths, host and port below (example values).
#   4. Optional RPC credentials — keep the password OUT of this file; create
#      ~/.config/tor-uploader/env (chmod 600) containing:
#        TOR_RPC_USER=admin
#        TOR_RPC_PASS=secret
#   5. systemctl --user daemon-reload
#   6. systemctl --user enable --now tor-uploader.service
#   7. loginctl enable-linger $USER    # keep running after logout (required!)
#
# Logs:  journalctl --user -u tor-uploader.service -f
# Check: systemctl --user status tor-uploader.service

[Unit]
Description=tor-uploader — watch a folder and upload torrents to Transmission
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Type=exec
ExecStart=%h/tor-uploader/dist/tor-uploader \
  --watch %h/torrents/watch \
  --archive %h/torrents/archive \
  --host 192.168.1.55 \
  --port 9091
EnvironmentFile=-%h/.config/tor-uploader/env
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=default.target
```

Design notes:

- **`Type=exec`** — foreground process; systemd supervises, restarts, and logs it. The tool never
  daemonizes itself.
- **`%h` specifier** — expands to the user's home directory, so the sample is portable across user
  accounts; the `ExecStart` paths/host/port are example values to edit.
- **`EnvironmentFile=-…`** — leading `-` makes the file optional (credentials are optional); when
  present it supplies `TOR_RPC_USER`/`TOR_RPC_PASS` without putting the password in the unit file
  (which is readable via `systemctl cat`/`systemctl show`).
- **`Restart=on-failure` + `RestartSec=10s`** — transient RPC/network failures self-heal; the
  tool's own retry queue (designs.md §9) handles per-file failures.
- **`StartLimitIntervalSec`/`StartLimitBurst`** — a persistent config error (exit 2) stops the
  restart loop after 5 attempts in 5 minutes instead of spinning forever; recover with
  `systemctl --user reset-failed tor-uploader.service`.
- **`Wants=` + `After=network-online.target`** — wait for the network before the first upload.

### 14.3 User-service caveats

- **Lingering is mandatory:** without `loginctl enable-linger $USER`, a user service is stopped
  when the user logs out. This is the most common user-service failure.
- All commands use `systemctl --user` (not the system manager); the unit lives in
  `~/.config/systemd/user/`.
- The service runs with the user's permissions — the watch/archive folders and the Transmission
  server must be reachable by that user.
- Logs go to the user journal: `journalctl --user -u tor-uploader.service`.
- Validate the unit before enabling: `systemd-analyze verify ~/.config/systemd/user/tor-uploader.service`.

## 15. Testing Strategy

### 15.1 Process rules

- **Test per iteration:** every implementation task ships with comprehensive unit tests in the same
  change. A task is not complete until its tests are written **and passing**.
- **No commit until green:** no changes are committed until the full suite (`npm test`) passes.
  Commits follow conventional-commit style (`feat:`, `test:`, `docs:`, `chore:`) per `AGENTS.md`.
- **Testability by design:** most, if not all, functions are implemented so they can be unit tested:
  - pure functions for logic (config resolution, URL construction, auth-header building, torrent
    filename matching) — no I/O, no globals;
  - dependency injection at every boundary (uploader, loggers, and directories are injected into
    the watcher; the uploader receives its endpoint/credentials via constructor);
  - small named helper exports (`buildRpcUrl`, `basicAuthHeader`, `isTorrentFile`) so individual
    functions are directly testable, not just reachable through the composed flow;
  - no hidden module-level mutable state; per-instance state lives in closures/class fields.

### 15.2 Per-module tests

- Runner: `node --test test/` with `node:test` + `node:assert/strict` (per AGENTS.md).
- **config:** pure function tests — precedence, missing options, `buildRpcUrl` construction from
  scheme/host/port/path (defaults, custom path, IPv6 bracketing), invalid port/scheme, user/pass
  pairing, `--help`.
- **uploader:** real `node:http` server on an ephemeral port emulating Transmission: 409 challenge
  flow, success parsing, `torrent-add` → `torrent_add` fallback, `basicAuthHeader` correctness,
  non-JSON body.
- **archiver:** temp dirs — move, collision suffix, archive dir auto-creation.
- **watcher:** temp dirs + fake uploader object (dependency injection); tiny poll interval; assert
  upload + archive happen, `isTorrentFile` matching, non-`.torrent` files ignored, failed upload
  stays and is retried. Waits are promise-based or bounded `waitFor` helpers that fail loudly — no
  arbitrary sleeps.
- **SEA build:** not unit-tested; verified by the manual smoke test (Task 8 in plans.md) which runs
  the built binary itself.

## 16. Assumptions and Open Questions

1. **The target is a Transmission RPC endpoint.** The program constructs
   `{scheme}://{host}:{port}{path}` with the conventional Transmission path `/transmission/rpc`
   (overridable via `--path` for reverse-proxy setups such as the earlier `/upload` example). If
   the target is actually a plain file-upload endpoint (not Transmission RPC), the uploader module
   would need a different transport — flagged here as the single assumption most worth confirming.
2. Watch folder is flat; subdirectories are ignored.
3. One Transmission server per process instance (no multi-server routing).
4. Authentication is HTTP basic auth via `--user`/`--pass` only (no token/cookie flows).
5. `.torrent` detection is by extension only; content validity is left to the server (an invalid
   file fails the RPC and is retried — operators should remove or fix such files manually).
6. **Build platform = deployment platform.** The SEA binary is built on (and for) the target
   platform's OS/architecture; no cross-compilation.
