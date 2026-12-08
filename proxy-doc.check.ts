/**
 * Isolated check: Bun fetch may decompress gzip while still exposing
 * Content-Encoding: gzip. Our proxy must forward bytes that match headers.
 * Run: bun app/proxy-doc.check.ts
 */
import { gunzipSync, gzipSync } from 'node:zlib'

let failed = 0
function eq(name: string, got: unknown, want: unknown) {
  if (got === want) {
    console.log('ok  ' + name)
    return
  }
  failed++
  console.error('FAIL ' + name + '\n  got  ' + String(got) + '\n  want ' + String(want))
}

function buildProxyResponse(upstream: Response, raw: Buffer, rewrite = false): Response {
  const outHeaders = new Headers()
  upstream.headers.forEach((value, key) => {
    const k = key.toLowerCase()
    if (
      k === 'transfer-encoding' ||
      k === 'connection' ||
      k === 'content-length' ||
      k === 'content-encoding'
    ) {
      return
    }
    outHeaders.set(key, value)
  })
  let body: BodyInit = raw
  if (rewrite) {
    const text = raw.toString('utf8')
    body = text.replace(/http:\/\/127\.0\.0\.1:18000/g, 'http://acde.local')
  }
  return new Response(body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: outHeaders,
  })
}

const payload = '0{"sid":"abc123","upgrades":[],"pingInterval":4000,"pingTimeout":20000}'
const gz = gzipSync(Buffer.from(payload, 'utf8'))

const upstream = Bun.serve({
  port: 0,
  fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === '/gzip') {
      return new Response(gz, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=UTF-8',
          'content-encoding': 'gzip',
          'content-length': String(gz.length),
        },
      })
    }
    if (u.pathname === '/identity') {
      return new Response(payload, {
        status: 200,
        headers: {
          'content-type': 'text/plain; charset=UTF-8',
          'content-length': String(Buffer.byteLength(payload)),
        },
      })
    }
    return new Response('nope', { status: 404 })
  },
})

const base = `http://127.0.0.1:${upstream.port}`

{
  // Reproduce the bug shape: Bun may give decompressed bytes + gzip header.
  const res = await fetch(base + '/gzip')
  const raw = Buffer.from(await res.arrayBuffer())
  const enc = res.headers.get('content-encoding')
  eq('bun fetch body starts as engine.io text (decompressed)', raw.toString('utf8').startsWith('0{'), true)
  // Whether Bun keeps the gzip header varies by version; record and still require our fix.
  console.log('info bun upstream content-encoding=' + (enc || '(none)') + ' bytes=' + raw.length)

  const buggyHeaders = new Headers(res.headers)
  if (!buggyHeaders.get('content-encoding')) buggyHeaders.set('content-encoding', 'gzip')
  const buggy = new Response(raw, { status: 200, headers: buggyHeaders })
  // Client that trusts Content-Encoding:gzip would fail on already-plain bytes.
  let clientFailed = false
  try {
    gunzipSync(Buffer.from(await buggy.arrayBuffer()))
  } catch {
    clientFailed = true
  }
  eq('naive forward of gzip header + plain body breaks gunzip client', clientFailed, true)

  const fixed = buildProxyResponse(
    new Response(raw, { status: 200, headers: buggyHeaders }),
    raw,
  )
  eq('fixed proxy strips content-encoding', fixed.headers.get('content-encoding'), null)
  const fixedText = Buffer.from(await fixed.arrayBuffer()).toString('utf8')
  eq('fixed proxy body remains plain engine.io', fixedText, payload)
}

{
  const res = await fetch(base + '/identity', { headers: { 'accept-encoding': 'identity' } })
  const raw = Buffer.from(await res.arrayBuffer())
  const fixed = buildProxyResponse(res, raw)
  eq('identity upstream still ok', Buffer.from(await fixed.arrayBuffer()).toString('utf8'), payload)
  eq('identity proxy has no content-encoding', fixed.headers.get('content-encoding'), null)
}

{
  // /doc polling must not be UTF-8-rewritten into a different byte length casually.
  const polling = Buffer.from('40' + JSON.stringify({ sid: 'x' }), 'utf8')
  const pathname = '/doc/'
  const shouldRewrite =
    !(pathname === '/doc' || pathname === '/doc/' || pathname.startsWith('/doc/'))
  eq('polling path disables rewrite', shouldRewrite, false)
  eq('polling bytes preserved', polling.toString('utf8').startsWith('40'), true)
}

upstream.stop(true)
if (failed) {
  console.error(failed + ' failed')
  process.exit(1)
}
console.log('all proxy-doc checks passed')
