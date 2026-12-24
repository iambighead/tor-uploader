import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { archiveFile } from '../src/archiver.js'

const tmpDirs = []

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tor-uploader-'))
  tmpDirs.push(dir)
  return dir
}

after(async () => {
  await Promise.all(tmpDirs.map((d) => fs.rm(d, { recursive: true, force: true })))
})

describe('archiveFile', () => {
  it('moves the file into the archive folder', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'torrent-bytes')

    const dest = await archiveFile(src, archive)

    assert.equal(dest, path.join(archive, 'demo.torrent'))
    assert.equal(await fs.readFile(dest, 'utf8'), 'torrent-bytes')
    await assert.rejects(fs.access(src))
  })

  it('creates the archive folder when missing', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'deep', 'archive')
    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'x')

    const dest = await archiveFile(src, archive)

    assert.equal(dest, path.join(archive, 'demo.torrent'))
    assert.equal(await fs.readFile(dest, 'utf8'), 'x')
  })

  it('suffixes colliding names instead of overwriting', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    await fs.mkdir(archive, { recursive: true })
    await fs.writeFile(path.join(archive, 'demo.torrent'), 'old')
    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'new')

    const dest = await archiveFile(src, archive)

    assert.equal(dest, path.join(archive, 'demo.1.torrent'))
    assert.equal(await fs.readFile(path.join(archive, 'demo.torrent'), 'utf8'), 'old')
    assert.equal(await fs.readFile(dest, 'utf8'), 'new')
  })

  it('finds the first free suffix when several collide', async () => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    await fs.mkdir(archive, { recursive: true })
    await fs.writeFile(path.join(archive, 'demo.torrent'), 'a')
    await fs.writeFile(path.join(archive, 'demo.1.torrent'), 'b')
    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'c')

    const dest = await archiveFile(src, archive)

    assert.equal(dest, path.join(archive, 'demo.2.torrent'))
  })

  it('falls back to copy+unlink when the move fails with EXDEV', async (t) => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'torrent-bytes')

    // Simulate a cross-device move failure. copyFile/unlink run for real,
    // so the actual data movement is verified; only link is stubbed.
    const exdev = Object.assign(new Error('cross-device link'), { code: 'EXDEV' })
    const link = t.mock.method(fs, 'link', async () => {
      throw exdev
    })

    const dest = await archiveFile(src, archive)

    assert.equal(link.mock.callCount(), 1)
    assert.equal(dest, path.join(archive, 'demo.torrent'))
    assert.equal(await fs.readFile(dest, 'utf8'), 'torrent-bytes')
    await assert.rejects(fs.access(src))
  })

  it('does not clobber when the destination is taken mid-move', async (t) => {
    const watch = await makeTempDir()
    const archive = path.join(watch, 'archive')
    const src = path.join(watch, 'demo.torrent')
    await fs.writeFile(src, 'new')

    // Simulate the check-then-act race: the name looks free, but is taken by
    // the time we move. The first link attempt fails with EEXIST; the retry
    // must land on the next candidate instead of overwriting anything.
    const realLink = fs.link
    let attempts = 0
    t.mock.method(fs, 'link', async (from, to) => {
      attempts++
      if (attempts === 1) {
        const e = new Error('file exists')
        e.code = 'EEXIST'
        throw e
      }
      return realLink(from, to)
    })

    const dest = await archiveFile(src, archive)

    assert.equal(attempts, 2)
    assert.equal(dest, path.join(archive, 'demo.1.torrent'))
    assert.equal(await fs.readFile(dest, 'utf8'), 'new')
    await assert.rejects(fs.access(src))
  })
})
