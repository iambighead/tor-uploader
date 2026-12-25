import { parseArgs } from 'node:util'
import path from 'node:path'

export const VERSION = '0.0.3'

export const USAGE = `tor-uploader — watch a folder for .torrent files and upload them to Transmission

Usage:
  tor-uploader --watch <dir> [--archive <dir>] --host <host> --port <port> [options]

Options:
  -w, --watch <dir>        Folder to watch for .torrent files    (env: TOR_WATCH_DIR)
  -a, --archive <dir>      Folder to archive uploaded files to;  (env: TOR_ARCHIVE_DIR)
                           if omitted, files are deleted after
                           a successful upload instead
      --host <host>        Transmission server hostname or IP    (env: TOR_RPC_HOST)
      --port <port>        Transmission RPC port, e.g. 9091      (env: TOR_RPC_PORT)
      --scheme <scheme>    http or https (default: http)         (env: TOR_RPC_SCHEME)
      --path <path>        RPC endpoint path                      (env: TOR_RPC_PATH)
                           (default: /transmission/rpc)
      --user <user>        RPC basic-auth username, with --pass   (env: TOR_RPC_USER)
      --pass <pass>        RPC basic-auth password, with --user   (env: TOR_RPC_PASS)
  -p, --poll <minutes>     Polling failsafe interval in minutes   (env: TOR_POLL_MINUTES)
                           (default: 10)
  -h, --help               Show this help
      --version            Show the version and exit

The RPC URL is constructed as {scheme}://{host}:{port}{path}, e.g.
  --host 192.168.1.55 --port 9091  ->  http://192.168.1.55:9091/transmission/rpc

CLI flags take precedence over environment variables.
`

const OPTIONS = {
  watch: { type: 'string', short: 'w' },
  archive: { type: 'string', short: 'a' },
  host: { type: 'string' },
  port: { type: 'string' },
  scheme: { type: 'string' },
  path: { type: 'string' },
  user: { type: 'string' },
  pass: { type: 'string' },
  poll: { type: 'string', short: 'p' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
}

/**
 * Build the Transmission RPC URL from its components. Pure function.
 * Bare IPv6 literals are wrapped in brackets.
 *
 * @param {{ scheme?: string, host: string, port: string | number, path?: string }} opts
 * @returns {URL}
 */
export function buildRpcUrl({ scheme = 'http', host, port, path = '/transmission/rpc' }) {
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error(`invalid scheme "${scheme}": must be http or https`)
  }
  if (!host) {
    throw new Error('host must not be empty')
  }
  const portNum = Number(port)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`invalid port "${port}": must be an integer between 1 and 65535`)
  }
  if (!path.startsWith('/')) {
    throw new Error(`invalid path "${path}": must start with /`)
  }
  const hostPart = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  try {
    return new URL(`${scheme}://${hostPart}:${portNum}${path}`)
  } catch {
    throw new Error(`invalid host "${host}": could not build a valid URL`)
  }
}

/**
 * Resolve configuration from CLI flags (highest precedence) and env vars.
 * Relative --watch/--archive are resolved to absolute paths here, so the
 * returned config never depends on the process CWD.
 *
 * @param {string[]} argv - process.argv.slice(2)
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ watchDir: string, archiveDir: string | undefined, rpc: { url: URL, user: string | null, pass: string | null }, pollMinutes: number } | null}
 *   watchDir/archiveDir are absolute; null when --help or --version was printed
 */
export function resolveConfig(argv, env = process.env) {
  const { values } = parseArgs({ args: argv, options: OPTIONS })

  const watchDir = values.watch ?? env.TOR_WATCH_DIR
  // An empty --archive "" is treated the same as omitted: normalize to
  // undefined so downstream code has a single "no archive dir" signal.
  const archiveDir = (values.archive ?? env.TOR_ARCHIVE_DIR) || undefined
  const host = values.host ?? env.TOR_RPC_HOST
  const port = values.port ?? env.TOR_RPC_PORT
  const scheme = values.scheme ?? env.TOR_RPC_SCHEME ?? 'http'
  const rpcPath = values.path ?? env.TOR_RPC_PATH ?? '/transmission/rpc'
  const user = values.user ?? env.TOR_RPC_USER ?? null
  const pass = values.pass ?? env.TOR_RPC_PASS ?? null
  const pollRaw = values.poll ?? env.TOR_POLL_MINUTES

  // Validate the arguments that do not depend on the required options first,
  // so a bad value is reported even when --help / --version is also present
  // (otherwise those flags would silently swallow the error and exit 0).
  if ((user === null) !== (pass === null)) {
    throw new Error('--user and --pass must be supplied together')
  }

  let pollMinutes = 10
  if (pollRaw !== undefined) {
    pollMinutes = Number(pollRaw)
    if (!Number.isFinite(pollMinutes) || pollMinutes <= 0) {
      throw new Error(`invalid --poll "${pollRaw}": must be a positive number of minutes`)
    }
  }

  if (values.help) {
    process.stdout.write(USAGE)
    process.exitCode = 0
    return null
  }

  if (values.version) {
    process.stdout.write(`tor-uploader ${VERSION}\n`)
    process.exitCode = 0
    return null
  }

  const missing = []
  if (!watchDir) missing.push('--watch (or TOR_WATCH_DIR)')
  if (!host) missing.push('--host (or TOR_RPC_HOST)')
  if (port === undefined) missing.push('--port (or TOR_RPC_PORT)')
  if (missing.length > 0) {
    throw new Error(`missing required option(s): ${missing.join(', ')}\n\n${USAGE}`)
  }

  // Resolve relative --watch/--archive against the CWD now, at config time,
  // so the rest of the program never depends on the process CWD later (it
  // could change, or differ from the systemd unit's WorkingDirectory).
  const absWatch = path.resolve(watchDir)
  const absArchive = archiveDir ? path.resolve(archiveDir) : undefined

  // Same folder for watch and archive would make every archived file
  // re-appear in the next scan -> infinite re-upload loop. Only relevant
  // when an archive dir is set (omitted archive = delete-after-upload).
  if (absArchive && absWatch === absArchive) {
    throw new Error('--archive must be a different folder than --watch (same folder causes an infinite re-upload loop)')
  }

  return {
    watchDir: absWatch,
    archiveDir: absArchive,
    rpc: { url: buildRpcUrl({ scheme, host, port, path: rpcPath }), user, pass },
    pollMinutes,
  }
}
