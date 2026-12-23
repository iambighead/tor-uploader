import { promises as fs, watch } from 'node:fs'
import path from 'node:path'
import { archiveFile } from './archiver.js'

const DEBOUNCE_MS = 1000 // let in-progress copies finish before reading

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
 * @param {(msg: string) => void} [opts.log] - stdout logger
 * @param {(msg: string) => void} [opts.logError] - stderr logger
 * @returns {{ stop(): void }}
 */
export function startWatcher({
  watchDir,
  archiveDir,
  uploader,
  pollMinutes,
  log = console.log,
  logError = console.error,
}) {
  const inFlight = new Set()
  let queue = Promise.resolve()
  let debounceTimer = null

  const stamp = () => new Date().toISOString()

  async function processFile(file) {
    const abs = path.resolve(file)
    try {
      const metainfo = await fs.readFile(abs)
      const added = await uploader.addTorrent(metainfo)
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
      // Leave the file in the watch folder; the poll failsafe retries it.
      logError(`${stamp()} failed ${path.basename(file)}: ${err.message}`)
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
