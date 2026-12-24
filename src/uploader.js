import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const REQUEST_TIMEOUT_MS = 60_000
const SESSION_ID_HEADER = 'x-transmission-session-id'
// torrent-add responses are tiny JSON; cap guards against a broken or
// hostile server (or MITM on plain http) streaming an unbounded body.
const MAX_RESPONSE_BYTES = 1_048_576 // 1 MB

/**
 * Error thrown when the server answers with a well-formed RPC response
 * whose `result` is not `"success"`. Carries a `permanent` flag so the
 * watcher can tell "the server rejected this torrent" (permanent — retrying
 * the same bytes will never help) from "the server/network is unavailable"
 * (transient — leave the file for the next poll).
 */
export class RpcError extends Error {
  /**
   * @param {string} message
   * @param {{ permanent?: boolean }} [opts]
   */
  constructor(message, { permanent = false } = {}) {
    super(message)
    this.name = 'RpcError'
    this.permanent = permanent
  }
}

/**
 * Build an HTTP Basic `Authorization` header value. Pure function.
 *
 * @param {string} user
 * @param {string} pass
 * @returns {string} e.g. `Basic YWRtaW46c2VjcmV0`
 */
export function basicAuthHeader(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

/**
 * Minimal Transmission RPC client: POST JSON, handle the 409 CSRF
 * session-id challenge, and add a torrent from raw .torrent bytes.
 *
 * Method name `torrent-add` works on all Transmission versions; if the
 * server rejects it as unknown (newer servers renamed it to
 * `torrent_add`), retry once with the alternate spelling.
 */
export class TransmissionUploader {
  #url
  #user
  #pass
  #sessionId = null

  /**
   * @param {{ url: URL, user?: string | null, pass?: string | null }} opts
   */
  constructor({ url, user = null, pass = null }) {
    this.#url = url
    this.#user = user
    this.#pass = pass
  }

  /**
   * Add a torrent to the session.
   * @param {Buffer} metainfo - raw .torrent file content
   * @returns {Promise<object>} the `torrent-added` or `torrent-duplicate` object
   */
  async addTorrent(metainfo) {
    const b64 = metainfo.toString('base64')

    let res = await this.#send(JSON.stringify({ method: 'torrent-add', arguments: { metainfo: b64 } }))
    let data = await readJson(res)
    if (data.result === 'success') return pickAdded(data)

    // Older/newer servers disagree on the method name; retry once with
    // the alternate spelling before giving up.
    res = await this.#send(JSON.stringify({ method: 'torrent_add', arguments: { metainfo: b64 } }))
    data = await readJson(res)
    if (data.result === 'success') return pickAdded(data)

    // A 2xx answer means the server understood the request and rejected the
    // torrent itself -> permanent. Any other status (4xx/5xx) is a server or
    // routing problem -> transient, worth retrying on a later poll.
    const permanent = res.statusCode >= 200 && res.statusCode < 300
    throw new RpcError(`transmission RPC error (HTTP ${res.statusCode}): ${describeError(data)}`, {
      permanent,
    })
  }

  /** POST a body, resolving the 409 CSRF challenge once. */
  async #send(body) {
    let res = await this.#post(body)
    if (res.statusCode === 409) {
      this.#sessionId = res.headers[SESSION_ID_HEADER] ?? null
      res = await this.#post(body)
    }
    return res
  }

  #post(body) {
    const url = this.#url
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    }
    if (this.#sessionId) headers['X-Transmission-Session-Id'] = this.#sessionId
    if (this.#user !== null && this.#pass !== null) {
      headers.Authorization = basicAuthHeader(this.#user, this.#pass)
    }

    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    return new Promise((resolve, reject) => {
      const req = send(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || undefined,
          path: `${url.pathname}${url.search}`,
          method: 'POST',
          headers,
        },
        (res) => {
          const chunks = []
          let received = 0
          res.on('data', (c) => {
            received += c.length
            if (received > MAX_RESPONSE_BYTES) {
              res.destroy(new Error(`transmission RPC response exceeded ${MAX_RESPONSE_BYTES} bytes`))
              return
            }
            chunks.push(c)
          })
          res.on('end', () => {
            res.rawBody = Buffer.concat(chunks)
            resolve(res)
          })
          res.on('error', reject)
        },
      )
      req.setTimeout(REQUEST_TIMEOUT_MS, () => {
        req.destroy(new Error(`transmission RPC request timed out after ${REQUEST_TIMEOUT_MS / 1000}s`))
      })
      req.on('error', reject)
      req.end(body)
    })
  }
}

function readJson(res) {
  try {
    return Promise.resolve(JSON.parse(res.rawBody.toString('utf8')))
  } catch {
    return Promise.reject(
      new Error(
        `transmission RPC returned non-JSON response (HTTP ${res.statusCode}): ${res.rawBody.toString('utf8').slice(0, 200)}`,
      ),
    )
  }
}

function pickAdded(data) {
  return (
    data.arguments?.['torrent-added'] ??
    data.arguments?.['torrent_added'] ??
    data.arguments?.['torrent-duplicate'] ??
    data.arguments?.['torrent_duplicate'] ??
    data.arguments
  )
}

function describeError(data) {
  if (data?.what) return String(data.what)
  return JSON.stringify(data).slice(0, 300)
}
