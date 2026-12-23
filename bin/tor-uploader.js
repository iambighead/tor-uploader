#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { resolveConfig } from '../src/config.js'
import { TransmissionUploader } from '../src/uploader.js'
import { startWatcher } from '../src/watcher.js'

function main() {
  let config
  try {
    config = resolveConfig(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`error: ${err.message}\n`)
    process.exitCode = 2
    return
  }
  if (config === null) return // --help already printed

  if (!existsSync(config.watchDir)) {
    process.stderr.write(`error: watch folder does not exist: ${config.watchDir}\n`)
    process.exitCode = 2
    return
  }

  const uploader = new TransmissionUploader(config.rpc)
  const watcher = startWatcher({
    watchDir: config.watchDir,
    archiveDir: config.archiveDir,
    uploader,
    pollMinutes: config.pollMinutes,
  })

  const archiveNote = config.archiveDir
    ? `archive: ${config.archiveDir}`
    : 'no archive dir — files will be deleted after upload'
  process.stdout.write(
    `tor-uploader: watching ${config.watchDir} -> ${config.rpc.url.href} ` +
      `(${archiveNote}, poll every ${config.pollMinutes} min)\n`,
  )

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      watcher.stop()
      process.exitCode = 0
    })
  }
}

main()
