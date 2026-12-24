import { promises as fs } from 'node:fs'
import path from 'node:path'

/**
 * Move an uploaded .torrent file into the archive folder.
 * Falls back to copy+unlink when source and archive are on
 * different filesystems (rename would fail with EXDEV).
 *
 * @param {string} filePath - absolute path of the file in the watch folder
 * @param {string} archiveDir - destination folder
 * @returns {Promise<string>} final path in the archive folder
 */
export async function archiveFile(filePath, archiveDir) {
  await fs.mkdir(archiveDir, { recursive: true })
  const dest = path.join(archiveDir, path.basename(filePath))

  // Don't clobber an earlier file with the same name.
  const finalDest = await uniquePath(dest)

  try {
    await fs.rename(filePath, finalDest)
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
    await fs.copyFile(filePath, finalDest)
    await fs.unlink(filePath)
  }
  return finalDest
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
