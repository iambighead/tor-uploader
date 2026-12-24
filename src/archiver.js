import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * Move an uploaded .torrent file into the archive folder without clobbering
 * an existing file of the same name. The move is atomic (link / copy with
 * EXCL, which fail with EEXIST if the name is taken) and retries with the
 * next numbered candidate on collision. Falls back to copy+unlink when
 * source and archive are on different filesystems (link fails with EXDEV).
 *
 * @param {string} filePath - absolute path of the file in the watch folder
 * @param {string} archiveDir - destination folder
 * @returns {Promise<string>} final path in the archive folder
 */
export async function archiveFile(filePath, archiveDir) {
  await fs.mkdir(archiveDir, { recursive: true })
  const dest = path.join(archiveDir, path.basename(filePath))
  const { dir, name, ext } = path.parse(dest)

  // Don't clobber an earlier file with the same name. The move is atomic
  // (fails with EEXIST if the name is taken), so on collision we just try
  // the next numbered candidate.
  for (let i = 0; ; i++) {
    const candidate = i === 0 ? dest : path.join(dir, `${name}.${i}${ext}`)
    try {
      await moveNoClobber(filePath, candidate)
      return candidate
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
}

async function moveNoClobber(src, dest) {
  try {
    // Hard link is atomic and fails with EEXIST if dest already exists.
    await fs.link(src, dest)
  } catch (err) {
    if (err.code !== 'EXDEV' && err.code !== 'EPERM') throw err
    // Cross-device: copy with EXCL (also fails if dest exists).
    await fs.copyFile(src, dest, fs.constants.COPYFILE_EXCL)
  }
  await fs.unlink(src)
}

async function uniquePath(dest) {
  if (!(await exists(dest))) return dest
  const dir = path.dirname(dest)
  const { name, ext } = path.parse(dest)
  for (let i = 1; ; i++) {
    const candidate = path.join(dir, `${name}.${i}${ext}`)
    if (!(await exists(candidate))) return candidate
  }
}

export { uniquePath }

async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}
