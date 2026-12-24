import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { buildRpcUrl, resolveConfig, USAGE, VERSION } from '../src/config.js'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

describe('buildRpcUrl', () => {
  it('builds the default URL', () => {
    const url = buildRpcUrl({ host: '192.168.1.55', port: '9091' })
    assert.equal(url.href, 'http://192.168.1.55:9091/transmission/rpc')
  })

  it('honors custom scheme and path', () => {
    const url = buildRpcUrl({ scheme: 'https', host: 'example.com', port: 8443, path: '/rpc' })
    assert.equal(url.href, 'https://example.com:8443/rpc')
  })

  it('normalizes default ports away (URL spec behavior)', () => {
    assert.equal(buildRpcUrl({ host: 'h', port: 80 }).href, 'http://h/transmission/rpc')
    assert.equal(buildRpcUrl({ scheme: 'https', host: 'h', port: 443 }).href, 'https://h/transmission/rpc')
  })

  it('brackets bare IPv6 hosts', () => {
    const url = buildRpcUrl({ host: '::1', port: 9091 })
    assert.equal(url.href, 'http://[::1]:9091/transmission/rpc')
  })

  it('leaves already-bracketed IPv6 hosts alone', () => {
    const url = buildRpcUrl({ host: '[fe80::1]', port: 9091 })
    assert.equal(url.href, 'http://[fe80::1]:9091/transmission/rpc')
  })

  it('rejects invalid schemes', () => {
    assert.throws(() => buildRpcUrl({ scheme: 'ftp', host: 'h', port: 1 }), /scheme/)
  })

  it('rejects invalid ports', () => {
    for (const port of ['0', '70000', 'abc', '90.5', '']) {
      assert.throws(() => buildRpcUrl({ host: 'h', port }), /port/, `port ${port}`)
    }
  })

  it('rejects paths without a leading slash', () => {
    assert.throws(() => buildRpcUrl({ host: 'h', port: 1, path: 'rpc' }), /path/)
  })

  it('rejects empty hosts', () => {
    assert.throws(() => buildRpcUrl({ host: '', port: 1 }), /host/)
  })
})

describe('resolveConfig', () => {
  const baseArgs = ['--watch', '/w', '--archive', '/a', '--host', '10.0.0.1', '--port', '9091']

  it('returns the full config from CLI flags', () => {
    const config = resolveConfig(baseArgs, {})
    assert.equal(config.watchDir, '/w')
    assert.equal(config.archiveDir, '/a')
    assert.equal(config.rpc.url.href, 'http://10.0.0.1:9091/transmission/rpc')
    assert.equal(config.rpc.user, null)
    assert.equal(config.rpc.pass, null)
    assert.equal(config.pollMinutes, 10)
  })

  it('CLI flags win over env vars', () => {
    const env = { TOR_WATCH_DIR: '/env-w', TOR_RPC_HOST: 'envhost', TOR_RPC_PORT: '1111' }
    const config = resolveConfig(baseArgs, env)
    assert.equal(config.watchDir, '/w')
    assert.equal(config.rpc.url.hostname, '10.0.0.1')
    assert.equal(config.rpc.url.port, '9091')
  })

  it('falls back to env vars when flags are absent', () => {
    const env = {
      TOR_WATCH_DIR: '/env-w',
      TOR_ARCHIVE_DIR: '/env-a',
      TOR_RPC_HOST: 'envhost',
      TOR_RPC_PORT: '1111',
      TOR_RPC_SCHEME: 'https',
      TOR_RPC_PATH: '/custom',
      TOR_RPC_USER: 'admin',
      TOR_RPC_PASS: 'secret',
      TOR_POLL_MINUTES: '5',
    }
    const config = resolveConfig([], env)
    assert.equal(config.watchDir, '/env-w')
    assert.equal(config.rpc.url.href, 'https://envhost:1111/custom')
    assert.equal(config.rpc.user, 'admin')
    assert.equal(config.rpc.pass, 'secret')
    assert.equal(config.pollMinutes, 5)
  })

  it('names every missing option in one error', () => {
    assert.throws(() => resolveConfig([], {}), (err) => {
      assert.match(err.message, /--watch/)
      assert.match(err.message, /--host/)
      assert.match(err.message, /--port/)
      return true
    })
  })

  it('accepts a missing archive dir (delete-after-upload mode)', () => {
    const config = resolveConfig(['--watch', '/w', '--host', 'h', '--port', '1'], {})
    assert.equal(config.archiveDir, undefined)
  })

  it('treats an empty --archive "" as omitted', () => {
    const config = resolveConfig(['--watch', '/w', '--archive', '', '--host', 'h', '--port', '1'], {})
    assert.equal(config.archiveDir, undefined)
  })

  it('treats an empty TOR_ARCHIVE_DIR as omitted', () => {
    const config = resolveConfig(['--watch', '/w', '--host', 'h', '--port', '1'], { TOR_ARCHIVE_DIR: '' })
    assert.equal(config.archiveDir, undefined)
  })

  it('rejects archive dir equal to watch dir', () => {
    assert.throws(
      () => resolveConfig(['--watch', '/w', '--archive', '/w', '--host', 'h', '--port', '1'], {}),
      /different folder/,
    )
  })

  it('rejects archive dir that resolves to the same folder as watch dir', () => {
    // 'watch' and './watch' are different strings but the same absolute path.
    assert.throws(
      () => resolveConfig(['--watch', 'watch', '--archive', './watch', '--host', 'h', '--port', '1'], {}),
      /different folder/,
    )
  })

  it('accepts archive dir inside the watch dir (subdir is safe)', () => {
    const config = resolveConfig(['--watch', '/w', '--archive', '/w/archive', '--host', 'h', '--port', '1'], {})
    assert.equal(config.archiveDir, '/w/archive')
  })

  it('normalizes relative --watch/--archive to absolute paths at config time', () => {
    const config = resolveConfig(
      ['--watch', 'watch', '--archive', 'archive', '--host', 'h', '--port', '1'],
      {},
    )
    assert.ok(path.isAbsolute(config.watchDir), 'watchDir should be absolute')
    assert.ok(path.isAbsolute(config.archiveDir), 'archiveDir should be absolute')
    assert.equal(config.watchDir, path.resolve('watch'))
    assert.equal(config.archiveDir, path.resolve('archive'))
  })

  it('rejects user without pass and vice versa', () => {
    assert.throws(
      () => resolveConfig([...baseArgs, '--user', 'admin'], {}),
      /together/,
    )
    assert.throws(
      () => resolveConfig([...baseArgs, '--pass', 'secret'], {}),
      /together/,
    )
  })

  it('accepts user and pass together', () => {
    const config = resolveConfig([...baseArgs, '--user', 'admin', '--pass', 'secret'], {})
    assert.equal(config.rpc.user, 'admin')
    assert.equal(config.rpc.pass, 'secret')
  })

  it('rejects invalid poll values', () => {
    for (const poll of ['0', '-5', 'abc']) {
      assert.throws(
        () => resolveConfig([...baseArgs, '--poll', poll], {}),
        /poll/,
        `poll ${poll}`,
      )
    }
  })

  it('accepts a fractional poll value', () => {
    const config = resolveConfig([...baseArgs, '--poll', '0.5'], {})
    assert.equal(config.pollMinutes, 0.5)
  })

  it('--help prints usage and returns null', () => {
    const original = process.stdout.write
    let captured = ''
    process.stdout.write = (chunk) => {
      captured += chunk
      return true
    }
    try {
      const result = resolveConfig(['--help'], {})
      assert.equal(result, null)
      assert.equal(captured, USAGE)
    } finally {
      process.stdout.write = original
    }
  })

  it('--version prints the version and returns null', () => {
    const original = process.stdout.write
    let captured = ''
    process.stdout.write = (chunk) => {
      captured += chunk
      return true
    }
    try {
      const result = resolveConfig(['--version'], {})
      assert.equal(result, null)
      assert.equal(captured, `tor-uploader ${VERSION}\n`)
    } finally {
      process.stdout.write = original
    }
  })

  it('--version still rejects a bad --poll instead of exiting 0', () => {
    assert.throws(() => resolveConfig(['--version', '--poll', 'abc'], {}), /poll/)
  })

  it('--help still rejects a --user without --pass instead of exiting 0', () => {
    assert.throws(() => resolveConfig(['--help', '--user', 'admin'], {}), /together/)
  })

  it('--version with valid extra args still prints and returns null', () => {
    const original = process.stdout.write
    let captured = ''
    process.stdout.write = (chunk) => {
      captured += chunk
      return true
    }
    try {
      const result = resolveConfig(['--version', '--poll', '5'], {})
      assert.equal(result, null)
      assert.equal(captured, `tor-uploader ${VERSION}\n`)
    } finally {
      process.stdout.write = original
    }
  })

  it('VERSION matches package.json (keeps the version in sync)', () => {
    assert.equal(VERSION, pkg.version)
  })
})
