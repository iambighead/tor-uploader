import { promises as fs, watch } from 'node:fs'
import path from 'node:path'
import { archiveFile, uniquePath } from './archiver.js'

const DEBOUNCE_MS = 1000 // let in-progress copies finish before reading
const MAX_RETRIES = 2 // "another 2 retry" -> 3 total attempts per file
const DEFAULT_RETRY_BASE_MS = 1000 // exponential backoff base: 1s, 2s, ...

/**
 * Case-insensitive `.torrent` extension match. Pure function.
 *
 * @param {string} name - file name
 * @returns {boolean}
 */
export function isTorrentFile(name) {
  return name.toLowerCase().endsWith('.torrent')
}

/**
 * Watch `watchDir` for .torrent files (inotify via fs.watch, with a
 * polling failsafe), upload each file to Transmission, and on success
 * archive it — or delete it when no archive dir is set. Failed uploads
 * stay in the watch folder and are retried on the next poll.
 *
 * @param {object} opts
 * @param {string} opts.watchDir
 * @param {string} [opts.archiveDir] - archive folder; when omitted/empty the
 *   torrent file is deleted after a successful upload instead of archived
 * @param {{ addTorrent(metainfo: Buffer): Promise<object> }} opts.uploader
 * @param {number} opts.pollMinutes - polling failsafe interval
 * @param {number} [opts.retryBaseMs] - base delay for exponential backoff
 *   between upload retries (default 1000 ms; tests pass ~0)
 * @param {(msg: string) => void} [opts.log] - stdout logger
 * @param {(msg: string) => void} [opts.logError] - stderr logger
 * @returns {{ stop(): void }}
 */
export function startWatcher({
  watchDir,
  archiveDir,
  uploader,
  pollMinutes,
  retryBaseMs = DEFAULT_RETRY_BASE_MS,
  log = console.log,
  logError = console.error,
}) {
  const inFlight = new Set()
  let queue = Promise.resolve()
  let debounceTimer = null

  const stamp = () => new Date().toISOString()
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

  /**
   * Upload with bounded retries and exponential backoff. Returns the added
   * torrent on success; throws the last error once all attempts are spent.
   * The error keeps its `permanent` flag so the caller can decide whether to
   * quarantine the file or leave it for the next poll.
   */
  async function uploadWithRetry(metainfo) {
    let lastErr
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(retryBaseMs * 2 ** (attempt - 1))
      try {
        return await uploader.addTorrent(metainfo)
      } catch (err) {
        lastErr = err
      }
    }
    throw lastErr
  }

  /**
   * Quarantine a permanently-rejected torrent by marking it `<name>.failed`
   * so the poll stops picking it up. When an archive dir is set the marked
   * file is moved there (alongside successfully uploaded torrents); with no
   * archive dir it stays in the watch folder — it is never deleted, since
   * deletion is reserved for successful uploads. Collision-safe throughout.
   */
  async function markFailed(abs) {
    const failedPath = await uniquePath(`${abs}.failed`)
    await fs.rename(abs, failedPath)
    if (archiveDir) {
      return await archiveFile(failedPath, archiveDir)
    }
    return failedPath
  }

  async function processFile(file) {
    const abs = path.resolve(file)
    try {
      const metainfo = await fs.readFile(abs)
      const added = await uploadWithRetry(metainfo)
      const nameSuffix = added?.name ? ` (torrent: ${added.name})` : ''
      if (archiveDir) {
        const dest = await archiveFile(abs, archiveDir)
        log(`${stamp()} uploaded ${path.basename(file)} -> ${dest}${nameSuffix}`)
      } else {
        // No archive dir configured: delete the file after a successful
        // upload instead of archiving it.
        await fs.unlink(abs)
        log(`${stamp()} uploaded ${path.basename(file)} — deleted after upload (no archive dir set)${nameSuffix}`)
      }
    } catch (err) {
      if (err.permanent) {
        // Server answered with a valid HTTP response but rejected the torrent
        // (e.g. HTTP 200 with result:"error"). Retrying the same bytes will
        // never help, so quarantine the file instead of looping forever.
        const failedPath = await markFailed(abs)
        logError(
          `${stamp()} failed ${path.basename(file)}: ${err.message} — marked ${path.basename(failedPath)}`,
        )
      } else {
        // Transient error (network timeout, HTTP 5xx, ...): leave the file in
        // the watch folder; the poll failsafe retries it.
        logError(`${stamp()} failed ${path.basename(file)}: ${err.message} — will retry on next poll`)
      }
    } finally {
      inFlight.delete(abs)
    }
  }

  function enqueue(file) {
    const abs = path.resolve(file)
    // Mark in-flight when queued, not when processing starts: a file still
    // waiting in the serialized queue must be skipped by the next scan, or
    // the poll re-queues it and it runs again after archiving (ENOENT noise).
    inFlight.add(abs)
    // Serialize uploads so we don't hammer the RPC server.
    queue = queue.then(() => processFile(file)).catch(() => {})
  }

  async function scan() {
    let entries
    try {
      entries = await fs.readdir(watchDir)
    } catch (err) {
      logError(`${stamp()} cannot read watch dir: ${err.message}`)
      return
    }
    for (const name of entries) {
      if (!isTorrentFile(name)) continue
      const abs = path.resolve(watchDir, name)
      if (inFlight.has(abs)) continue
      enqueue(abs)
    }
  }

  // Event-based watching (inotify on Linux). Events can fire while a file
  // is still being written, so debounce before scanning.
  // NOTE: use the callback `watch` (FSWatcher), not `fs.promises.watch`
  // (an async generator with no close()/on()).
  let watcher = null
  try {
    watcher = watch(watchDir, () => {
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(scan, DEBOUNCE_MS)
    })
    watcher.on('error', (err) => logError(`${stamp()} watch error: ${err.message}`))
  } catch (err) {
    logError(`${stamp()} fs.watch unavailable (${err.message}); relying on polling only`)
  }

  const pollTimer = setInterval(scan, pollMinutes * 60_000)

  scan() // initial sweep: pick up files that arrived while we were down

  return {
    stop() {
      clearTimeout(debounceTimer)
      clearInterval(pollTimer)
      watcher?.close()
    },
  }
}
