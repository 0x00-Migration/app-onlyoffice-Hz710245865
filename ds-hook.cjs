// Preloaded into the official DocService/FileConverter pkg process.
// Intercepts document URL downloads and save callbacks so they do not
// need a TCP listener on the app backend (18081) or a second HTTP shell.
'use strict'
try {
  const fs = require('fs')
  const path = require('path')
  const http = require('http')
  const https = require('https')

  const workRoot = process.env.ONLYOFFICE_WORK_ROOT || ''
  const docsRoot = process.env.ONLYOFFICE_DOCS_ROOT || (workRoot ? path.join(workRoot, 'ds-data', 'docs') : '')
  const cacheRoot = process.env.ONLYOFFICE_CACHE_ROOT || (workRoot ? path.join(workRoot, 'ds-data', 'cache', 'files') : '')
  const inboxDir = process.env.ONLYOFFICE_CALLBACK_INBOX || (workRoot ? path.join(workRoot, 'ds-data', 'callback-inbox') : '')
  const listenSock = process.env.ONLYOFFICE_LISTEN_SOCK || ''
  const listenPort = Number(process.env.ONLYOFFICE_LISTEN_PORT || 18000)

  function log(msg) {
    try {
      const logRoot = process.env.ONLYOFFICE_DATA_ROOT || workRoot
      if (!logRoot) return
      fs.appendFileSync(path.join(logRoot, 'ds-logs', 'ds-hook.log'), new Date().toISOString() + ' ' + msg + '\n')
    } catch (_) {}
  }

  function parseTarget(url, options) {
    let u = null
    let opts = options
    if (typeof url === 'string' || (url && typeof url === 'object' && url.href && url.pathname)) {
      try { u = typeof url === 'string' ? new URL(url) : new URL(url.href || String(url)) } catch (_) {}
    }
    if (!u && typeof url === 'object' && url && !url.href) opts = url
    const host = (u && u.hostname) || (opts && (opts.hostname || opts.host)) || ''
    const port = (u && u.port) ? Number(u.port) : Number((opts && opts.port) || (u && u.protocol === 'https:' ? 443 : 80))
    const pathname = (u && u.pathname) || (opts && opts.path && String(opts.path).split('?')[0]) || '/'
    const method = ((opts && opts.method) || 'GET').toUpperCase()
    return { host, port, pathname, method }
  }

  function isCallback(t) {
    if (/^\/(callback|ds-callback)(\/|$)/.test(t.pathname)) return true
    if (t.port === 18081) return true
    return false
  }

  function isDocStore(t) {
    return t.pathname === '/doc-store' || t.pathname.startsWith('/doc-store/')
  }

  function collectBody(args, options) {
    // http.request signatures vary; body is written later via req.write.
    return { options, args }
  }

  function mockResponse(status, headers, body, callback) {
    const { Readable, PassThrough } = require('stream')
    const sock = new PassThrough()
    const incoming = new Readable({ read() {} })
    incoming.statusCode = status
    incoming.statusMessage = status === 200 ? 'OK' : 'Error'
    incoming.headers = Object.assign({ 'content-type': 'application/json' }, headers || {})
    incoming.httpVersion = '1.1'
    incoming.socket = sock
    incoming.on = incoming.addListener
    const req = new PassThrough()
    req.abort = function () {}
    req.setTimeout = function () { return req }
    req.setHeader = function () {}
    req.getHeader = function () { return undefined }
    req.removeHeader = function () {}
    let chunks = []
    req.on('data', function (c) { chunks.push(c) })
    const origEnd = req.end.bind(req)
    req.end = function (d, enc, cb) {
      if (d) chunks.push(Buffer.from(d, enc))
      const raw = Buffer.concat(chunks.map(function (c) { return Buffer.isBuffer(c) ? c : Buffer.from(c) }))
      try { if (typeof req._onEnd === 'function') req._onEnd(raw) } catch (_) {}
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'function' ? body(raw) : body || '')
      incoming.headers['content-length'] = String(buf.length)
      incoming.push(buf)
      incoming.push(null)
      if (typeof callback === 'function') callback(incoming)
      req.emit('response', incoming)
      return origEnd.call(req, undefined, enc, cb)
    }
    return req
  }

  function handleCallbackBody(raw) {
    let data = {}
    try { data = raw && raw.length ? JSON.parse(raw.toString('utf8')) : {} } catch (_) { data = {} }
    // This process is the only committer. The inbox is a fallback for the
    // app backends, used only when the commit here could not be done.
    const done = ingestCallback(data)
    if (!done) {
      try {
        if (inboxDir) {
          fs.mkdirSync(inboxDir, { recursive: true })
          const name = Date.now() + '-' + Math.random().toString(16).slice(2) + '.json'
          const tmp = path.join(inboxDir, name + '.tmp')
          fs.writeFileSync(tmp, JSON.stringify(data))
          fs.renameSync(tmp, path.join(inboxDir, name))
        }
      } catch (e) { log('inbox write failed ' + e) }
    }
    return Buffer.from('{"error":0}')
  }

  function fileNameForKey(key) {
    try {
      const keys = JSON.parse(fs.readFileSync(path.join(docsRoot, 'keys.json'), 'utf8'))
      if (keys[key]) return keys[key]
      const stripped = String(key).replace(/_\d+$/, '')
      if (keys[stripped]) return keys[stripped]
    } catch (_) {}
    return null
  }

  // The <key>_<n> suffix is random, so pick the newest output by mtime, and
  // only of the document's own type (Download As PDF uses the same layout).
  function findLatestOutput(key, ext) {
    const dataDir = path.join(cacheRoot, 'data')
    if (!fs.existsSync(dataDir)) return null
    const wanted = ext ? ['output.' + ext] : ['output.docx', 'output.xlsx', 'output.pptx']
    let best = null
    let bestMtime = -1
    for (const n of fs.readdirSync(dataDir)) {
      if (n !== key && !n.startsWith(key + '_')) continue
      for (const w of wanted) {
        const p = path.join(dataDir, n, w)
        try {
          const m = fs.statSync(p).mtimeMs
          if (m > bestMtime) { best = p; bestMtime = m }
        } catch (_) {}
      }
    }
    return best
  }

  function resolveCacheUrl(urlStr) {
    if (!urlStr) return null
    let pathname = String(urlStr)
    try { pathname = new URL(urlStr).pathname } catch (_) {}
    const marker = '/cache/files/'
    const idx = pathname.indexOf(marker)
    if (idx < 0) return null
    let rel = decodeURIComponent(pathname.slice(idx + marker.length))
    const parts = rel.split('/').filter(Boolean)
    if (parts.length >= 2 && parts[parts.length - 1] === parts[parts.length - 2]) {
      rel = parts.slice(0, -1).join('/')
    }
    const full = path.resolve(cacheRoot, rel)
    const root = path.resolve(cacheRoot)
    if (full !== root && !full.startsWith(root + path.sep)) return null
    return full
  }

  // Returns true when the callback needs nothing more (committed, or nothing
  // to commit); false when it should be retried by an app backend.
  function ingestCallback(data) {
    if (!data || (data.status !== 2 && data.status !== 6) || !data.key) return true
    try {
      const name = fileNameForKey(data.key)
      if (!name || !docsRoot) { log('no file for key ' + data.key); return false }
      const ext = path.extname(name).slice(1).toLowerCase()
      let src = data.url ? resolveCacheUrl(data.url) : null
      if (!src || !fs.existsSync(src)) src = findLatestOutput(data.key, ext)
      if (!src) { log('no output for key ' + data.key); return false }
      if (path.extname(src).slice(1).toLowerCase() !== ext) {
        log('skip other format ' + src + ' for ' + name)
        return true
      }
      const dest = path.join(docsRoot, name)
      const srcStat = fs.statSync(src)
      if (srcStat.size < 32) return false
      if (fs.existsSync(dest)) {
        const destStat = fs.statSync(dest)
        if (destStat.mtimeMs > srcStat.mtimeMs && destStat.size >= 32) {
          log('skip older source ' + name + ' key=' + data.key + ' status=' + data.status)
          return true
        }
      }
      const tmp = dest + '.' + process.pid + '.' + Date.now() + '.' + Math.random().toString(16).slice(2) + '.tmp'
      fs.copyFileSync(src, tmp)
      if (fs.statSync(tmp).size >= 32) {
        fs.renameSync(tmp, dest)
        log('saved ' + name + ' from ' + src + ' key=' + data.key + ' status=' + data.status)
        try {
          fs.appendFileSync(path.join(docsRoot, 'saves.log'), new Date().toISOString() + ' saved ' + name + ' from ' + src + ' key=' + data.key + ' status=' + data.status + ' by=ds-hook bytes=' + fs.statSync(dest).size + '\n')
        } catch (_) {}
        return true
      }
      try { fs.unlinkSync(tmp) } catch (_) {}
      return false
    } catch (e) { log('ingest failed ' + e); return false }
  }

  function serveDocStore(pathname) {
    const name = path.basename(pathname)
    if (!name || name === '.' || name === '..' || !docsRoot) return null
    const full = path.join(docsRoot, name)
    if (!fs.existsSync(full)) return null
    return fs.readFileSync(full)
  }

  function patchRequest(mod) {
    const orig = mod.request
    if (!orig || orig.__dopameHooked) return
    function wrapped(url, options, callback) {
      let cb = callback
      let opts = options
      if (typeof options === 'function') { cb = options; opts = undefined }
      const t = parseTarget(url, typeof url === 'object' && !url.href ? url : opts)
      if (isCallback(t) && t.method !== 'GET') {
        const req = mockResponse(200, { 'content-type': 'application/json' }, function (raw) {
          return handleCallbackBody(raw)
        }, cb)
        req._onEnd = function (raw) { /* handled in mockResponse body fn */ }
        log('callback intercepted ' + t.method + ' ' + t.pathname)
        return req
      }
      if (isDocStore(t) && (t.method === 'GET' || t.method === 'HEAD')) {
        const buf = serveDocStore(t.pathname)
        if (buf) {
          log('doc-store intercepted ' + t.pathname + ' ' + buf.length)
          return mockResponse(200, { 'content-type': 'application/octet-stream' }, buf, cb)
        }
      }
      // DocService builds absolute URLs from the page's host (http://acde.local/…)
      // and sometimes fetches them itself (image by URL, cached files). The
      // sandbox cannot resolve acde.local and has no port 80, so send those
      // requests back to this DocService.
      const selfTarget = t.port === listenPort ||
        t.host === 'acde.local' ||
        ((t.host === '127.0.0.1' || t.host === 'localhost') && t.port === 80)
      if (selfTarget && !listenSock && t.port !== listenPort) {
        const next = Object.assign({}, typeof url === 'object' && !url.href ? url : (opts || {}))
        next.hostname = '127.0.0.1'
        next.port = listenPort
        delete next.host
        if (typeof url === 'string') {
          try {
            const u = new URL(url)
            next.path = u.pathname + u.search
            next.protocol = 'http:'
          } catch (_) {}
          return orig.call(this, next, cb)
        }
        return orig.call(this, next, typeof url === 'function' ? url : cb)
      }
      if (listenSock && selfTarget) {
        const next = Object.assign({}, typeof url === 'object' && !url.href ? url : (opts || {}))
        next.socketPath = listenSock
        next.hostname = 'localhost'
        delete next.host
        delete next.port
        if (typeof url === 'string') {
          try {
            const u = new URL(url)
            next.path = u.pathname + u.search
          } catch (_) {}
          return orig.call(this, next, cb)
        }
        return orig.call(this, next, typeof url === 'function' ? url : cb)
      }
      return orig.apply(this, arguments)
    }
    wrapped.__dopameHooked = true
    wrapped.orig = orig
    mod.request = wrapped
    if (mod.get) {
      mod.get = function () {
        const req = wrapped.apply(this, arguments)
        if (req && typeof req.end === 'function') req.end()
        return req
      }
    }
  }

  patchRequest(http)
  patchRequest(https)

  if (listenSock) {
    const origListen = http.Server.prototype.listen
    if (!origListen.__dopameHooked) {
      http.Server.prototype.listen = function () {
        const args = Array.prototype.slice.call(arguments)
        let port
        let restStart = 0
        if (typeof args[0] === 'number') { port = args[0]; restStart = 1 }
        else if (typeof args[0] === 'object' && args[0] && !Array.isArray(args[0])) {
          port = args[0].port
          restStart = 1
        }
        if (port == null || Number(port) === listenPort) {
          log('listen redirected to ' + listenSock + ' (was port ' + port + ')')
          const rest = args.slice(restStart)
          return origListen.call(this, listenSock, ...rest)
        }
        return origListen.apply(this, args)
      }
      http.Server.prototype.listen.__dopameHooked = true
    }
  }

  log('loaded workRoot=' + workRoot + ' sock=' + listenSock)
} catch (err) {
  try {
    const fs = require('fs')
    const path = require('path')
    const wr = process.env.ONLYOFFICE_DATA_ROOT || process.env.ONLYOFFICE_WORK_ROOT
    if (wr) fs.appendFileSync(path.join(wr, 'ds-logs', 'ds-hook.log'), 'hook failed ' + err + '\n')
  } catch (_) {}
}
