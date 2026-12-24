import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isTorrentFile, startWatcher } from '../src/watcher.js'

const tmpDirs = []
const watchers = []

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tor-uploader-watch-'))
  tmpDirs.push(dir)
  return dir
}

function makeFakeUploader({ failFirst = false } = {}) {
  const uploader = {
    calls: [],
    async addTorrent(buf) {
      uploader.calls.push(buf)
      if (failFirst && uploader.calls.length === 1) {
        throw new Error('simulated RPC failure')
      }
      return { name: 'demo' }
    },
  }
  return uploader
}

function startTrackedWatcher(opts) {
  const watcher = startWatcher({
    pollMinutes: 0.001, // ~60 ms: tests never depend on inotify timing
    log: () => {},
    logError: () => {},
    ...opts,
  })
  watchers.push(watcher)
  return watcher
}

async function waitFor(predicate, { timeout = 5000, interval = 20 } = {}) {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, interval))
  }
  throw new Error(`waitFor timed out after ${timeout}ms`)
}

// Bounded wait for negative assertions (proving something does NOT happen).
// Generous upper bound: if the behavior were broken, it would show far sooner.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

after(async () => {
  for (const w of watchers) w.stop()
  await Promise.all(tmpDirs.map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe('isTorrentFile', () => {
  it('matches .torrent case-insensitively', () => {
    assert.equal(isTorrentFile('demo.torrent'), true)
    assert.equal(isTorrentFile('DEMO.TORRENT'), true)
    assert.equal(isTorrentFile('Demo.Torrent'), true)
  })

  it('rejects non-torrent names', () => {
    assert.equal(isTorrentFile('notes.txt'), false)
    assert.equal(isTorrentFile('demo.torrents'), false)
    assert.equal(isTorrentFile('demo'), false)
  })

  it('matches a bare .torrent dotfile (endsWith semantics)', () => {
    assert.equal(isTorrentFile('.torrent'), true)
  })
})

describe('startWatcher', () => {
  it('uploads and archives a .torrent file', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = makeFakeUploader()
    startTrackedWatcher({ watchDir: watch, archiveDir: archive, uploader })

    const bytes = Buffer.from('d8:announce36:http://example.com/announce')
    await fs.writeFile(path.join(watch, 'demo.torrent'), bytes)

    await waitFor(async () => {
      try {
        await fs.access(path.join(archive, 'demo.torrent'))
        return true
      } catch {
        return false
      }
    })

    assert.equal(uploader.calls.length, 1)
    assert.deepEqual(uploader.calls[0], bytes)
    assert.equal(await fs.readFile(path.join(archive, 'demo.torrent'), 'utf8'), bytes.toString())
  })

  it('deletes the file after upload when no archive dir is set', async () => {
    const watch = await makeTempDir()
    const uploader = makeFakeUploader()
    const logs = []
    startTrackedWatcher({
      watchDir: watch,
      archiveDir: undefined, // no archive dir -> delete after upload
      uploader,
      log: (m) => logs.push(m),
    })

    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'bytes')

    await waitFor(async () => {
      try {
        await fs.access(src)
        return false // still present -> not processed yet
      } catch {
        return true // gone -> deleted
      }
    })

    assert.equal(uploader.calls.length, 1)
    // The log must clearly state the file was deleted because no archive dir
    // is set.
    assert.ok(
      logs.some((m) => /deleted after upload/.test(m) && /no archive dir/.test(m)),
      `expected a delete-mode log line, got: ${JSON.stringify(logs)}`,
    )
  })

  it('ignores non-torrent files', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = makeFakeUploader()
    startTrackedWatcher({ watchDir: watch, archiveDir: archive, uploader })

    await fs.writeFile(path.join(watch, 'notes.txt'), 'hello')

    await sleep(300) // > 2 poll cycles at 60 ms
    assert.equal(uploader.calls.length, 0)
    assert.equal(await fs.readFile(path.join(watch, 'notes.txt'), 'utf8'), 'hello')
  })

  it('retries a transient upload failure within the processing cycle', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = makeFakeUploader({ failFirst: true })
    startTrackedWatcher({ watchDir: watch, archiveDir: archive, uploader, retryBaseMs: 0 })

    await fs.writeFile(path.join(watch, 'demo.torrent'), 'bytes')

    await waitFor(async () => {
      try {
        await fs.access(path.join(archive, 'demo.torrent'))
        return true
      } catch {
        return false
      }
    })

    assert.equal(uploader.calls.length, 2)
  })

  it('marks a permanently-rejected torrent as .failed and archives it', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = {
      calls: [],
      async addTorrent(buf) {
        uploader.calls.push(buf)
        const err = new Error('transmission RPC error (HTTP 200): bad torrent')
        err.permanent = true
        throw err
      },
    }
    startTrackedWatcher({ watchDir: watch, archiveDir: archive, uploader, retryBaseMs: 0 })

    await fs.writeFile(path.join(watch, 'demo.torrent'), 'bytes')

    // With an archive dir set, the .failed file is moved there (not left in
    // the watch folder).
    await waitFor(async () => {
      try {
        await fs.access(path.join(archive, 'demo.torrent.failed'))
        return true
      } catch {
        return false
      }
    })

    // Original file is gone from the watch folder; uploader was called 3
    // times (initial + 2 retries).
    await assert.rejects(fs.access(path.join(watch, 'demo.torrent')))
    assert.equal(uploader.calls.length, 3)
    // The .failed file is not a .torrent, so the poll will not re-pick it.
    await sleep(200)
    assert.equal(uploader.calls.length, 3)
  })

  it('keeps a permanently-rejected torrent in the watch folder when no archive dir is set', async () => {
    const watch = await makeTempDir()
    const uploader = {
      calls: [],
      async addTorrent(buf) {
        uploader.calls.push(buf)
        const err = new Error('transmission RPC error (HTTP 200): bad torrent')
        err.permanent = true
        throw err
      },
    }
    // No archive dir: the .failed file must stay put, NOT be deleted.
    startTrackedWatcher({ watchDir: watch, archiveDir: undefined, uploader, retryBaseMs: 0 })

    await fs.writeFile(path.join(watch, 'demo.torrent'), 'bytes')

    await waitFor(async () => {
      try {
        await fs.access(path.join(watch, 'demo.torrent.failed'))
        return true
      } catch {
        return false
      }
    })

    // Quarantined in place (never deleted) and not re-picked by the poll.
    assert.equal(await fs.readFile(path.join(watch, 'demo.torrent.failed'), 'utf8'), 'bytes')
    await assert.rejects(fs.access(path.join(watch, 'demo.torrent')))
    assert.equal(uploader.calls.length, 3)
    await sleep(200)
    assert.equal(uploader.calls.length, 3)
  })

  it('leaves a transiently-failed torrent in place for the next poll', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = {
      calls: [],
      async addTorrent(buf) {
        uploader.calls.push(buf)
        throw new Error('connect ECONNREFUSED') // transient: no permanent flag
      },
    }
    // Poll far in the future so only the initial event-driven pass runs.
    startTrackedWatcher({
      watchDir: watch,
      archiveDir: archive,
      uploader,
      retryBaseMs: 0,
      pollMinutes: 1000,
    })

    await fs.writeFile(path.join(watch, 'demo.torrent'), 'bytes')

    // Wait for the bounded retry loop to exhaust (3 attempts).
    await waitFor(() => uploader.calls.length >= 3)
    await sleep(200) // give any stray re-queue a chance to fire
    assert.equal(uploader.calls.length, 3)

    // File stays put for the next poll; no .failed quarantine.
    assert.equal(await fs.readFile(path.join(watch, 'demo.torrent'), 'utf8'), 'bytes')
    await assert.rejects(fs.access(path.join(watch, 'demo.torrent.failed')))
  })

  it('processes nothing after stop()', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = makeFakeUploader()
    const watcher = startTrackedWatcher({ watchDir: watch, archiveDir: archive, uploader })
    watcher.stop()

    await fs.writeFile(path.join(watch, 'demo.torrent'), 'bytes')

    await sleep(300) // > 2 poll cycles at 60 ms
    assert.equal(uploader.calls.length, 0)
    await fs.access(path.join(watch, 'demo.torrent')) // still in watch dir
  })

  it('picks up files that existed before startup (initial sweep)', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    await fs.writeFile(path.join(watch, 'old.torrent'), 'old-bytes')
    const uploader = makeFakeUploader()
    startTrackedWatcher({ watchDir: watch, archiveDir: archive, uploader })

    await waitFor(async () => {
      try {
        await fs.access(path.join(archive, 'old.torrent'))
        return true
      } catch {
        return false
      }
    })
    assert.equal(uploader.calls.length, 1)
  })

  it('detects files via fs.watch events with polling disabled', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const uploader = makeFakeUploader()
    // Polling interval set so large it never fires during the test, so the
    // only way the file gets processed is the inotify event path.
    // (1000 min ≈ 16.7 h — under Node's 2^31 ms timer overflow limit.)
    startTrackedWatcher({
      watchDir: watch,
      archiveDir: archive,
      uploader,
      pollMinutes: 1000,
    })

    await fs.writeFile(path.join(watch, 'event.torrent'), 'event-bytes')

    // fs.watch fires, then the 1 s debounce elapses, then the scan runs.
    await waitFor(async () => {
      try {
        await fs.access(path.join(archive, 'event.torrent'))
        return true
      } catch {
        return false
      }
    }, { timeout: 5000 })
    assert.equal(uploader.calls.length, 1)
  })

  it('does not re-queue a file that is still waiting in the queue', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const errors = []
    const calls = []
    // Slow uploader (300 ms each) so the serialized queue backs up and a file
    // waits. With a short poll, the old code re-queued the waiting file; the
    // duplicate then ran after archiving and logged a false ENOENT failure.
    const uploader = {
      async addTorrent(buf) {
        calls.push(buf.toString())
        await new Promise((r) => setTimeout(r, 300))
        return { name: 'x' }
      },
    }
    startTrackedWatcher({
      watchDir: watch,
      archiveDir: archive,
      uploader,
      pollMinutes: 0.002, // ~120 ms
      logError: (m) => errors.push(m),
    })

    await fs.writeFile(path.join(watch, 'a.torrent'), 'AAA')
    await fs.writeFile(path.join(watch, 'b.torrent'), 'BBB')

    await waitFor(async () => {
      try {
        await fs.access(path.join(archive, 'a.torrent'))
        await fs.access(path.join(archive, 'b.torrent'))
        return true
      } catch {
        return false
      }
    })
    // Bounded wait so any stray duplicate queue entry has time to fire
    // (the regression signal is a false ENOENT in `errors`).
    await sleep(400)

    assert.equal(calls.filter((c) => c === 'AAA').length, 1)
    assert.equal(calls.filter((c) => c === 'BBB').length, 1)
    assert.deepEqual(errors, []) // no false "failed ... ENOENT" after success
  })
})
