import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { basicAuthHeader, RpcError, TransmissionUploader } from '../src/uploader.js'

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler)
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve(server))
  })
}

function stopServer(server) {
  server.closeAllConnections?.()
  server.close()
}

function rpcUrl(server) {
  return new URL(`http://127.0.0.1:${server.address().port}/transmission/rpc`)
}

function collectBody(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => resolve(body))
  })
}

describe('basicAuthHeader', () => {
  it('builds the header value', () => {
    assert.equal(basicAuthHeader('admin', 'secret'), 'Basic YWRtaW46c2VjcmV0')
  })

  it('round-trips special characters', () => {
    const user = 'us er'
    const pass = 'p@ss:wörd'
    assert.equal(
      basicAuthHeader(user, pass),
      `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
    )
  })
})

describe('TransmissionUploader', () => {
  it('resolves the 409 CSRF challenge and returns the added torrent', async () => {
    const requests = []
    const server = await startServer(async (req, res) => {
      const data = JSON.parse(await collectBody(req))
      requests.push({ headers: req.headers, data })
      if (!req.headers['x-transmission-session-id']) {
        res.writeHead(409, { 'X-Transmission-Session-Id': 'test-session-id' })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({ result: 'success', arguments: { 'torrent-added': { id: 1, name: 'demo' } } }),
      )
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      const metainfo = Buffer.from('d8:announce36:http://example.com/announce')
      const added = await uploader.addTorrent(metainfo)
      assert.equal(added.name, 'demo')
      assert.equal(requests.length, 2)
      assert.equal(requests[0].data.method, 'torrent-add')
      assert.equal(requests[1].headers['x-transmission-session-id'], 'test-session-id')
      assert.equal(requests[1].data.arguments.metainfo, metainfo.toString('base64'))
    } finally {
      stopServer(server)
    }
  })

  it('returns the torrent-duplicate object so the name is available', async () => {
    const server = await startServer(async (req, res) => {
      await collectBody(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          result: 'success',
          arguments: { 'torrent-duplicate': { id: 3, name: 'already-there' } },
        }),
      )
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      const added = await uploader.addTorrent(Buffer.from('x'))
      assert.equal(added.name, 'already-there')
      assert.equal(added.id, 3)
    } finally {
      stopServer(server)
    }
  })

  it('falls back to torrent_add when torrent-add is unknown', async () => {
    const methods = []
    const server = await startServer(async (req, res) => {
      const data = JSON.parse(await collectBody(req))
      methods.push(data.method)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (data.method === 'torrent-add') {
        res.end(JSON.stringify({ result: 'error', what: 'unrecognized method' }))
      } else {
        res.end(
          JSON.stringify({ result: 'success', arguments: { 'torrent-added': { id: 2, name: 'new' } } }),
        )
      }
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      const added = await uploader.addTorrent(Buffer.from('x'))
      assert.equal(added.name, 'new')
      assert.deepEqual(methods, ['torrent-add', 'torrent_add'])
    } finally {
      stopServer(server)
    }
  })

  it('rejects when the response body exceeds the size cap', async () => {
    const server = await startServer(async (req, res) => {
      await collectBody(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      // Stream well past the 1 MB cap. Swallow the error Node emits on the
      // server side when the client aborts mid-response.
      res.on('error', () => {})
      const chunk = 'x'.repeat(256 * 1024) // 256 KB
      for (let i = 0; i < 8; i++) res.write(chunk) // 8 * 256 KB = 2 MB
      res.end()
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      await assert.rejects(uploader.addTorrent(Buffer.from('x')), /response exceeded/)
    } finally {
      stopServer(server)
    }
  })

  it('sends the basic auth header when credentials are supplied', async () => {
    let authHeader = 'unset'
    const server = await startServer(async (req, res) => {
      authHeader = req.headers.authorization ?? null
      await collectBody(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result: 'success', arguments: { 'torrent-added': { id: 1 } } }))
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server), user: 'admin', pass: 'secret' })
      await uploader.addTorrent(Buffer.from('x'))
      assert.equal(authHeader, 'Basic YWRtaW46c2VjcmV0')
    } finally {
      stopServer(server)
    }
  })

  it('omits the auth header when no credentials are supplied', async () => {
    let authHeader = 'unset'
    const server = await startServer(async (req, res) => {
      authHeader = req.headers.authorization ?? null
      await collectBody(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result: 'success', arguments: { 'torrent-added': { id: 1 } } }))
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      await uploader.addTorrent(Buffer.from('x'))
      assert.equal(authHeader, null)
    } finally {
      stopServer(server)
    }
  })

  it('rejects with status and body snippet on a non-JSON error response', async () => {
    const server = await startServer(async (req, res) => {
      await collectBody(req)
      res.writeHead(500)
      res.end('boom')
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      await assert.rejects(uploader.addTorrent(Buffer.from('x')), /HTTP 500[\s\S]*boom/)
    } finally {
      stopServer(server)
    }
  })

  it('rejects when both method spellings fail', async () => {
    const server = await startServer(async (req, res) => {
      await collectBody(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result: 'error', what: 'no filename or metainfo specified' }))
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      await assert.rejects(
        uploader.addTorrent(Buffer.from('x')),
        /HTTP 200.*no filename or metainfo specified/,
      )
    } finally {
      stopServer(server)
    }
  })

  it('flags a 2xx RPC error as permanent', async () => {
    const server = await startServer(async (req, res) => {
      await collectBody(req)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result: 'error', what: 'bad torrent' }))
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      await assert.rejects(uploader.addTorrent(Buffer.from('x')), (err) => {
        assert.ok(err instanceof RpcError)
        assert.equal(err.permanent, true)
        return true
      })
    } finally {
      stopServer(server)
    }
  })

  it('flags a 5xx RPC error as transient', async () => {
    const server = await startServer(async (req, res) => {
      await collectBody(req)
      res.writeHead(503, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ result: 'error', what: 'service unavailable' }))
    })
    try {
      const uploader = new TransmissionUploader({ url: rpcUrl(server) })
      await assert.rejects(uploader.addTorrent(Buffer.from('x')), (err) => {
        assert.ok(err instanceof RpcError)
        assert.equal(err.permanent, false)
        return true
      })
    } finally {
      stopServer(server)
    }
  })
})
