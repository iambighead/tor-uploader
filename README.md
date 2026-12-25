# tor-uploader

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

Watch a folder for `.torrent` files and automatically add them to a
[Transmission](https://transmissionbt.com/) server over its RPC API — then
archive them (or delete them, if no archive folder is set) so they are
never uploaded twice.

Zero runtime dependencies. Runs as a plain Node.js script or as a single
self-contained executable.

## Features

- **Event-driven** — picks up new `.torrent` files instantly via inotify
  (`fs.watch`), with a polling failsafe (default: every 10 minutes) for
  missed events and files that arrived while the watcher was down.
- **Reliable uploads** — handles Transmission's `409` CSRF session-id
  challenge, retries with the alternate `torrent_add` method name for newer
  servers, and treats duplicate torrents as success (idempotent retries).
- **Bounded retries with backoff** — a failed upload is retried up to 2 more
  times with exponential backoff (1 s, 2 s). If the server answers with a
  valid HTTP response but rejects the torrent (e.g. HTTP 200 with
  `result:"error"`), the file is quarantined as `<name>.failed` so it stops
  being retried: moved into the archive folder when one is set, or left in
  the watch folder otherwise (never deleted — deletion is only for successful
  uploads with no archive folder). Network errors and HTTP 5xx leave the file
  in place for the next poll.
- **Retry queue** — transiently-failed uploads stay in the watch folder and
  are retried on the next poll; nothing is lost on restart.
- **Safe archiving** — uploaded files are moved to an archive folder with
  collision-safe naming (`.1`, `.2`, …) and a copy+unlink fallback across
  filesystems. Omit `--archive` and files are simply deleted after a
  successful upload instead.
- **Configurable without a config file** — CLI flags or environment
  variables only.
- **Single-binary deployment** — build a standalone executable with Node's
  built-in SEA support; no Node.js needed on the target machine.

## How it works

```
watch folder ──(inotify event / poll)──> upload via RPC (≤3 attempts, backoff)
                                              │
                              ┌───────────────┴───────────────┐
                            success                        failure
                              │                               │
                              ▼                               ▼
                        archive folder            ┌──────────┴──────────┐
                                          server rejected torrent   network / 5xx
                                                  │                   │
                                                  ▼                   ▼
                                            <name>.failed      stays in watch folder,
                                            quarantined:       retried on next poll
                                            archive folder if set,
                                            else kept in watch folder
```

1. The watcher scans the watch folder at startup, then reacts to filesystem
   events (debounced 1 s so partially-copied files are not read too early)
   and to a periodic poll.
2. Each `.torrent` file is read and sent to the Transmission RPC endpoint as
   a base64 `metainfo` payload (`torrent-add`, falling back to `torrent_add`).
   A failed attempt is retried up to 2 more times with exponential backoff.
3. On success the file is moved to the archive folder (or deleted when no
   archive folder is set).
4. On failure the error is classified: if the server answered with a valid
   HTTP response but rejected the torrent, the file is renamed to
   `<name>.failed` so it is never retried — moved into the archive folder when
   one is set, or left in the watch folder otherwise (never deleted; deletion
   is only for successful uploads with no archive folder). Network errors and
   HTTP 5xx leave the file in place for the next poll cycle.
5. Uploads are serialized so the RPC server is never hammered.

## Quickstart

Requires Node.js 20+ to run from source (Node.js 25.5+ to *build* the
single-binary — see [Building](#building)).

```bash
git clone <this repo> && cd tor-uploader
npm install

node bin/tor-uploader.js \
  --watch ~/torrents/watch \
  --archive ~/torrents/archive \
  --host 192.168.1.55 \
  --port 9091
```

Drop a `.torrent` file into `~/torrents/watch` and you should see:

```
tor-uploader: watching /home/you/torrents/watch -> http://192.168.1.55:9091/transmission/rpc (archive: /home/you/torrents/archive, poll every 10 min)
2026-12-23T14:42:30.108Z uploaded ubuntu-24.04.torrent -> /home/you/torrents/archive/ubuntu-24.04.torrent (torrent: ubuntu-24.04)
```

## Usage

```
tor-uploader --watch <dir> [--archive <dir>] --host <host> --port <port> [options]
```

The RPC URL is constructed from its components:
`{scheme}://{host}:{port}{path}` — e.g. `--host 192.168.1.55 --port 9091`
becomes `http://192.168.1.55:9091/transmission/rpc`.

### Options

| Flag | Env variable | Default | Description |
|------|--------------|---------|-------------|
| `-w, --watch <dir>` | `TOR_WATCH_DIR` | — (required) | Folder to watch for `.torrent` files |
| `-a, --archive <dir>` | `TOR_ARCHIVE_DIR` | — | Folder to archive uploaded files to; if omitted, files are deleted after a successful upload |
| `--host <host>` | `TOR_RPC_HOST` | — (required) | Transmission server hostname or IP |
| `--port <port>` | `TOR_RPC_PORT` | — (required) | RPC port, e.g. `9091` |
| `--scheme <scheme>` | `TOR_RPC_SCHEME` | `http` | `http` or `https` |
| `--path <path>` | `TOR_RPC_PATH` | `/transmission/rpc` | RPC endpoint path (useful behind a reverse proxy) |
| `--user <user>` | `TOR_RPC_USER` | — | Basic-auth username (with `--pass`) |
| `--pass <pass>` | `TOR_RPC_PASS` | — | Basic-auth password (with `--user`) |
| `-p, --poll <minutes>` | `TOR_POLL_MINUTES` | `10` | Polling failsafe interval |
| `-h, --help` | | | Show help |

CLI flags take precedence over environment variables. `--user` and `--pass`
must be supplied together.

### Examples

With credentials via environment (recommended — keeps the password out of
`ps` output and shell history):

```bash
export TOR_RPC_USER=admin
export TOR_RPC_PASS=secret
./tor-uploader -w ~/torrents/watch -a ~/torrents/archive \
  --host 192.168.1.55 --port 9091
```

With credentials on the command line (quick to type, but the password is
visible to every user on the machine via `ps` and stays in your shell
history — avoid on shared or production systems):

```bash
./tor-uploader -w ~/torrents/watch -a ~/torrents/archive \
  --host 192.168.1.55 --port 9091 --user admin --pass secret
```

Behind an HTTPS reverse proxy with a custom path:

```bash
./tor-uploader -w ~/torrents/watch -a ~/torrents/archive \
  --scheme https --host nas.example.com --port 443 --path /transmission/rpc
```

## Building

The single-binary build uses Node's built-in [Single Executable
Applications](https://nodejs.org/api/single-executable-applications.html)
support (`node --build-sea`), which requires **Node.js 25.5 or newer** (not
backported to 22/24). The resulting binary is Linux x64 — rebuild on the
target architecture if needed.

```bash
npm install        # installs esbuild (the only dependency, dev-only)
npm run build      # -> dist/tor-uploader
```

`npm run build` does two things:

1. `esbuild` bundles the ESM sources into `dist/bundle.mjs`.
2. `node --build-sea sea-config.json` injects the bundle into a copy of the
   Node runtime, producing the standalone `dist/tor-uploader` executable
   (~59 MB).

Verify it works:

```bash
./dist/tor-uploader --help
```

The binary needs nothing else on the target machine — copy it anywhere and
run it.

## Running as a systemd service

A sample **user-level** unit is provided at
[`deploy/tor-uploader.service`](deploy/tor-uploader.service). Install it as
the user that should own the torrents:

```bash
# 1. Build the binary (see above) and copy the unit
mkdir -p ~/.config/systemd/user
cp deploy/tor-uploader.service ~/.config/systemd/user/

# 2. Edit the copy: set ExecStart paths, --host and --port

# 3. Optional: RPC credentials in a 0600 env file (not in the unit)
mkdir -p ~/.config/tor-uploader
printf 'TOR_RPC_USER=admin\nTOR_RPC_PASS=secret\n' > ~/.config/tor-uploader/env
chmod 600 ~/.config/tor-uploader/env

# 4. Enable and start
systemctl --user daemon-reload
systemctl --user enable --now tor-uploader.service

# 5. Keep it running after logout (required for user services)
loginctl enable-linger $USER
```

Useful commands:

```bash
systemctl --user status tor-uploader.service
journalctl --user -u tor-uploader.service -f
```

## Development

```bash
npm install
npm test        # run the unit tests via the built-in node:test runner
```

Layout:

```
bin/tor-uploader.js   CLI entry point (arg parsing, signal handling)
src/config.js         CLI/env resolution, RPC URL construction
src/uploader.js       Transmission RPC client
src/archiver.js       collision-safe file archiving
src/watcher.js        inotify + polling watcher, upload queue
test/                 unit tests (node:test)
deploy/               sample systemd unit
docs/                 design and implementation plan
```

## Troubleshooting

- **`error: missing required option(s)`** — you must supply watch dir,
  host and port (via flags or env vars). Run `--help` for the full list.
  (`--archive` is optional; without it, files are deleted after upload.)
- **Uploads fail with a connection error** — check that the Transmission
  daemon is running and that `--host`/`--port` are reachable
  (`curl -v http://host:port/transmission/rpc` should return a Transmission
  RPC error, not a connection refusal).
- **`401 Unauthorized`** — Transmission has RPC authentication enabled;
  pass `--user`/`--pass` (or `TOR_RPC_USER`/`TOR_RPC_PASS`).
- **Files pile up in the watch folder** — check the logs
  (`journalctl --user -u tor-uploader.service -f`); transiently-failed
  uploads are retried automatically on the next poll, so the cause is usually
  an unreachable server or bad credentials.
- **Files renamed to `<name>.failed`** — the server answered with a valid HTTP
  response but rejected the torrent (e.g. a corrupt or malformed `.torrent`).
  These are quarantined so they are not retried forever: moved into the
  archive folder when one is set, or left in the watch folder otherwise (never
  deleted). Inspect the log line for the server's reason, then fix or remove
  the file.
- **`node --build-sea` not available** — you need Node.js ≥ 25.5 to build
  the single binary; run from source instead (`node bin/tor-uploader.js`).

## License

[MITNC-1.1](LICENSE) — MIT + No Capture License: MIT-style permissive
terms for everyone except Excluded Parties — AI labs that train on public
works and then restrict public research or VIP-gate frontier models.
Source-available, not OSI open source. See the [LICENSE](LICENSE) file
for the full text.