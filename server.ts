import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  committedMtime,
  ensureDocument,
  getDocsRoot,
  handleCallbackBody,
  importDocument,
  initDocsStore,
  keyBelongsToDocument,
  listDocs,
  listRememberedKeys,
  readLastDoc,
  rememberLastDoc,
} from './docs-store'
import {
  docServiceFetch,
  ensureDocService,
  getDocServiceDiagnostics,
  getDocServiceTarget,
  ownsDocService,
  recoverDocService,
  resolveRuntimeRoot,
} from './ds-host'
import { resolveDataRoot, resolveDsRoot, resolveSidecar, resolveWorkRoot } from './paths'

const DS_ROOT = resolveDsRoot()
const WORK_ROOT = resolveWorkRoot()
initDocsStore(WORK_ROOT)
const DS_OPTS = { workRoot: WORK_ROOT, dsRoot: DS_ROOT }
// Kick off the start now; dsReady() also retries after a failed start
// (ensureDocService drops a rejected promise) and follows a recovery.
void ensureDocService(DS_OPTS).catch((err) => console.error('[oo] DocService start failed:', err))
function dsReady() {
  return ensureDocService(DS_OPTS)
}
const RUNTIME_ROOT = resolveRuntimeRoot(WORK_ROOT)
const DATA_ROOT = resolveDataRoot(WORK_ROOT)

/** Page scripts live in their own files (listed in backend.files). */
function loadPageScript(name: string): string {
  const file = resolveSidecar(name)
  if (!file) throw new Error(`${name} missing next to the backend (acde.config.jsonc backend.files)`)
  return readFileSync(file, 'utf8').replace(/<\/script/gi, '<\\/script')
}
const BOOT_JS = loadPageScript('dopame-boot.js')
const UI_JS = loadPageScript('dopame-ui.js')

function resolveAgainst(baseDir: string, rel: string): string {
  if (!rel) return rel
  if (/^(?:[a-z]+:|\/|#)/i.test(rel)) return rel
  try {
    return new URL(rel, 'http://acde.local' + (baseDir.endsWith('/') ? baseDir : baseDir + '/')).pathname
  } catch {
    return rel
  }
}

function rewriteRelativeUrls(html: string, baseDir: string): string {
  return html.replace(/\b(src|href)=(["'])([^"']*)\2/gi, (_m, attr, q, val) => {
    return `${attr}=${q}${resolveAgainst(baseDir, val)}${q}`
  })
}



type PageInit = { kind: string; lastDoc: { id: string; fileType: string } | null }

function scriptTag(js: string): string {
  return `<script>${js}</script>`
}

function injectEditorHtml(html: string, baseHref: string | undefined, init: PageInit): string {
  if (baseHref) {
    html = rewriteRelativeUrls(html, baseHref)
    if (!html.includes('<base ')) {
      html = html.replace(/<head([^>]*)>/i, (m) => `${m}\n<base href="${baseHref}">`)
    }
    // require(['app']) needs the editor directory as baseUrl.
    // app.js then overwrites baseUrl with '../../', which must become /web-apps/apps/
    // (two levels up from documenteditor/main), not the page URL /.
    if (html.includes('require.js') && !html.includes('__dopameRequireBase')) {
      const hook = `<script>void function(){if(window.require&&require.config){var _c=require.config.bind(require);require.config=function(cfg){if(cfg&&typeof cfg.baseUrl==="string"&&cfg.baseUrl.charAt(0)!=="/"&&cfg.baseUrl.indexOf("://")<0)cfg.baseUrl="/web-apps/apps/";return _c(cfg)};window.__dopameRequireBase=true}}();</script>`
      html = html.replace(
        /(<script[^>]*requirejs\/require\.js[^>]*><\/script>)/,
        `$1\n${hook}`,
      )
    }
    if (html.includes("require(['app'])") && !html.includes('__dopameRequireApp')) {
      html = html.replace(
        "require(['app'])",
        `require.config({baseUrl:${JSON.stringify(baseHref)}});window.__dopameRequireApp=true;require(['app'])`,
      )
    }
  }
  // Boot goes first in <head> (after <base>): it must run before any editor
  // script reads location.search or the DOM APIs it patches. Replacement
  // functions, not strings: the scripts contain "$" sequences.
  const initJson = JSON.stringify(init).replace(/</g, '\\u003c')
  const boot = scriptTag(`window.__dopameInit=${initJson};`) + scriptTag(BOOT_JS)
  if (/<base [^>]*>/i.test(html)) html = html.replace(/(<base [^>]*>)/i, (m) => `${m}\n${boot}`)
  else if (/<head[^>]*>/i.test(html)) html = html.replace(/(<head[^>]*>)/i, (m) => `${m}\n${boot}`)
  else html = boot + html
  const ui = scriptTag(UI_JS)
  if (html.includes('</head>')) html = html.replace('</head>', () => ui + '</head>')
  else html = ui + html
  return html
}


const EDITOR_INDEX_PATHS = new Set([
  '/web-apps/apps/documenteditor/main/index.html',
  '/web-apps/apps/spreadsheeteditor/main/index.html',
  '/web-apps/apps/presentationeditor/main/index.html',
  '/web-apps/apps/pdfeditor/main/index.html',
])

function editorKindFromFileType(fileType: string): { type: string; path: string } {
  const t = (fileType || 'docx').toLowerCase()
  if (/^(xls|xlsx|ods|csv|tsv|xlsm|xlt|xltx|xlsb)$/.test(t)) {
    return { type: 'cell', path: '/web-apps/apps/spreadsheeteditor/main/index.html' }
  }
  if (/^(pps|ppsx|ppt|pptx|odp|pot|potx|pptm|ppsm)$/.test(t)) {
    return { type: 'slide', path: '/web-apps/apps/presentationeditor/main/index.html' }
  }
  if (/^(pdf|djvu|xps|oxps)$/.test(t)) {
    return { type: 'pdf', path: '/web-apps/apps/pdfeditor/main/index.html' }
  }
  return { type: 'word', path: '/web-apps/apps/documenteditor/main/index.html' }
}

// Document open URL and save callback are intercepted in-process by
// app/ds-hook.cjs (preloaded into DocService). They are not fetched over
// a TCP shell on 18081. The app talks to DocService through a unix socket
// when the hook can bind one, otherwise 127.0.0.1:18000 as a last resort.
const DOC_OPEN_URL_ORIGIN = 'http://127.0.0.1:18081'
const DOC_CALLBACK_URL = 'http://127.0.0.1:18081/callback'

const DOC_PROXY_PREFIXES = [
  '/doc/',
  // Image upload: sdkjs POSTs to ../../../../upload/<docId>. Without this
  // the request got our 404 and the editor said "Image URL is incorrect".
  '/upload/',
  '/downloadfile/',
  '/printfile/',
  '/savefile/',
  '/downloadas',
  '/convert',
  '/convertservice.ashx',
  '/coauthoring',
  '/command',
  '/cache/',
  '/internal/',
]

const CACHE_ROOT =
  process.env.ONLYOFFICE_CACHE_ROOT ||
  path.join(resolveDataRoot(WORK_ROOT), 'ds-data', 'cache', 'files')

async function serveCacheFile(urlPath: string): Promise<Response | null> {
  const raw = decodeURIComponent(urlPath.split('?')[0])
  if (raw !== '/cache/files' && !raw.startsWith('/cache/files/')) return null
  const rel = raw.slice('/cache/files'.length)
  const candidates = [rel]
  // Clients sometimes append the filename twice: /Editor.bin/Editor.bin
  const parts = rel.split('/').filter(Boolean)
  if (parts.length >= 2 && parts[parts.length - 1] === parts[parts.length - 2]) {
    candidates.push('/' + parts.slice(0, -1).join('/'))
  }
  for (const c of candidates) {
    const filePath = safeJoin(CACHE_ROOT, c)
    if (!filePath) continue
    const res = await serveFile(filePath)
    if (res.status !== 404) return res
  }
  return null
}

function proxyWindowTag(request: Request, url: URL): string {
  const fromHeader = request.headers.get('x-dopame-window') || request.headers.get('x-oo-window')
  if (fromHeader) return fromHeader.slice(0, 64)
  const user = url.searchParams.get('user')
  if (user) return user.slice(0, 64)
  const sid = url.searchParams.get('sid')
  if (sid) return 'sid:' + sid.slice(0, 24)
  return 'anon'
}

function shouldRewriteProxyText(pathname: string, contentType: string, _raw: Buffer): boolean {
  // Keep Engine.IO / Socket.IO polling (/doc) and binary cache bodies byte-identical.
  if (pathname === '/doc' || pathname === '/doc/' || pathname.startsWith('/doc/')) return false
  if (pathname.startsWith('/cache/')) return false
  const ct = contentType.toLowerCase()
  return ct.includes('javascript') || ct.includes('json') || ct.startsWith('text/')
}

async function proxyDocService(request: Request, url: URL): Promise<Response> {
  if (request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
    // Direct fetch() of a WebSocket upgrade corrupts frames on this runtime.
    // Socket.IO will fall back to HTTP polling, which we can proxy.
    return new Response('websocket disabled', { status: 426 })
  }
  try {
    await dsReady()
  } catch (err) {
    return new Response('docservice not started: ' + (err instanceof Error ? err.message : String(err)), { status: 503 })
  }
  const started = Date.now()
  const windowTag = proxyWindowTag(request, url)
  const sid = url.searchParams.get('sid') || ''
  const headers = new Headers()
  request.headers.forEach((value, key) => {
    const k = key.toLowerCase()
    if (
      k === 'host' ||
      k === 'content-length' ||
      k === 'connection' ||
      k === 'upgrade' ||
      k === 'accept-encoding'
    ) {
      return
    }
    headers.set(key, value)
  })
  // Bun fetch may auto-decompress; force identity so Content-Encoding matches bytes we forward.
  headers.set('accept-encoding', 'identity')
  // The page is http://acde.local, but requests reach the backend with
  // Host: localhost (no port). DocService builds absolute URLs (cache files,
  // uploaded images, downloads) from these headers, and http://localhost/...
  // fails in the page. ds-hook.cjs routes DocService's own fetches of
  // acde.local back to itself.
  headers.set('host', 'acde.local')
  headers.set('x-forwarded-host', 'acde.local')
  headers.set('x-forwarded-proto', 'http')
  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
  }
  if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
    // Preserve raw POST body for Engine.IO polling; do not UTF-8 re-encode.
    init.body = request.body
    ;(init as { duplex?: string }).duplex = 'half'
  }
  let res: Response
  try {
    res = await docServiceFetch(url.pathname + url.search, init)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(
      `[oo-proxy] window=${windowTag} sid=${sid || '-'} ${request.method} ${url.pathname} error=${msg} ms=${Date.now() - started}`,
    )
    // The window whose sandbox held DocService was closed: start one here.
    // The editor's own reconnect then lands on the new instance.
    void recoverDocService().catch((e) => console.error('[oo-proxy] DocService recovery failed:', e))
    return new Response('docservice unreachable, restarting', { status: 503 })
  }
  const outHeaders = new Headers()
  res.headers.forEach((value, key) => {
    const k = key.toLowerCase()
    // Drop hop-by-hop and any encoding/length that may no longer match the body Bun gave us.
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
  const upstreamEncoding = res.headers.get('content-encoding') || ''
  const raw = Buffer.from(await res.arrayBuffer())
  let body: BodyInit = raw
  const contentType = res.headers.get('content-type') || ''
  if (raw.length < 2_000_000 && shouldRewriteProxyText(url.pathname, contentType, raw)) {
    const text = raw.toString('utf8')
    const rewritten = rewriteDocServiceUrls(text)
    if (rewritten !== text) {
      body = rewritten
      outHeaders.delete('content-length')
    }
  }
  console.log(
    `[oo-proxy] window=${windowTag} sid=${sid || '-'} ${request.method} ${url.pathname}${url.search ? '?…' : ''} status=${res.status} enc=${upstreamEncoding || 'identity'} bytes=${raw.length} ms=${Date.now() - started}`,
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers: outHeaders })
}

function rewriteDocServiceUrls(text: string): string {
  return text
    .replace(/http:\/\/127\.0\.0\.1:18000/g, 'http://acde.local')
    .replace(/http:\/\/localhost:18000/g, 'http://acde.local')
    .replace(/http:\/\/127\.0\.0\.1(?!:18081)/g, 'http://acde.local')
    .replace(/http:\/\/localhost(?!:18081)/g, 'http://acde.local')
}

const recentEditorSessions: Array<{
  at: string
  id: string
  fileType: string
  key: string
  user: string
  preferredKey: string | null
  usedPreferredKey: boolean
}> = []

function rememberEditorSession(entry: (typeof recentEditorSessions)[number]) {
  recentEditorSessions.unshift(entry)
  if (recentEditorSessions.length > 12) recentEditorSessions.length = 12
  try {
    const file = path.join(resolveDataRoot(WORK_ROOT), 'ds-data', 'docs', 'active-sessions.json')
    const payload = {
      updatedAt: new Date().toISOString(),
      backendPid: process.pid,
      sessions: recentEditorSessions,
    }
    // best-effort shared breadcrumb for ISO side-by-side compares
    writeFileSync(file, JSON.stringify(payload, null, 2) + '\n')
  } catch {
    // ignore
  }
}

/** Every window is the same Dopame login; extra windows are tele-xxxx. */
function userName(id: string): string {
  if (id === 'tele') return 'tele'
  if (/^tele-[a-z0-9]+$/.test(id)) return 'tele（另一个窗口）'
  return id
}

async function editorConfig(url: URL) {
  await dsReady()
  const fileType = (url.searchParams.get('fileType') || 'docx').toLowerCase()
  const kind = editorKindFromFileType(fileType)
  const id = url.searchParams.get('id') || 'work'
  const preferredKeyRaw = (url.searchParams.get('key') || '').trim()
  const preferredKey =
    preferredKeyRaw && keyBelongsToDocument(preferredKeyRaw, id, fileType) ? preferredKeyRaw : null
  const doc = await ensureDocument(id, fileType, DS_ROOT, preferredKey)
  // These URLs are consumed inside DocService; ds-hook.cjs serves /doc-store
  // from disk and handles /ds-callback in-process (no TCP fileserver).
  const docUrl = DOC_OPEN_URL_ORIGIN + '/doc-store/' + doc.fileName
  const user = (url.searchParams.get('user') || 'tele').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'tele'
  rememberLastDoc(doc.id, doc.fileType)
  rememberEditorSession({
    at: new Date().toISOString(),
    id: doc.id,
    fileType: doc.fileType,
    key: doc.key,
    user,
    preferredKey: preferredKeyRaw || null,
    usedPreferredKey: !!preferredKey,
  })
  return {
    documentType: kind.type,
    document: {
      title: doc.title,
      url: docUrl,
      fileType: doc.fileType,
      key: doc.key,
      permissions: { edit: true, download: true, print: true },
    },
    editorConfig: {
      mode: 'edit',
      lang: url.searchParams.get('lang') || 'zh-CN',
      callbackUrl: DOC_CALLBACK_URL,
      customization: {
        anonymous: { request: false, label: 'tele' },
        help: false,
        // Ctrl+S / the save button commit to disk at once (status 6), not
        // only at the next autoAssembly tick.
        forcesave: true,
      },
      user: { id: user, name: userName(user) },
    },
  }
}


// ------------------------------------------------------------ app API ---

const PEER_TTL_MS = 10_000
const peersDir = path.join(RUNTIME_ROOT, 'peers')

function writePeer(win: string, info: Record<string, unknown>) {
  mkdirSync(peersDir, { recursive: true })
  const file = path.join(peersDir, win + '.json')
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ ...info, ts: Date.now() }))
  renameSync(tmp, file)
}

/** Editor windows (not host pages) with a fresh heartbeat, other than `self`. */
function otherEditors(self: string): number {
  let n = 0
  let names: string[] = []
  try {
    names = readdirSync(peersDir)
  } catch {
    return 0
  }
  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.json') || name === self + '.json') continue
    try {
      const peer = JSON.parse(readFileSync(path.join(peersDir, name), 'utf8')) as { ts?: number; role?: string }
      if (peer.role === 'editor' && typeof peer.ts === 'number' && now - peer.ts < PEER_TTL_MS) n++
    } catch {
      // being written or gone
    }
  }
  return n
}

function cleanWin(raw: string | null): string {
  return (raw || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
}

/** forcesave, then wait until the file on disk is newer (or nothing to save). */
async function flushDocument(key: string): Promise<{ error: number; saved: boolean; message?: string }> {
  await dsReady()
  const before = await committedMtime(key)
  const res = await docServiceFetch('/command', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ c: 'forcesave', key }),
  })
  let error = -1
  try {
    error = Number(((await res.json()) as { error?: number }).error)
  } catch {
    // not JSON
  }
  // 4: no changes since the last save; 1: key unknown (nobody editing).
  if (error !== 0) return { error, saved: false }
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    if ((await committedMtime(key)) > before) return { error: 0, saved: true }
    await new Promise((r) => setTimeout(r, 250))
  }
  return { error: 0, saved: false, message: 'forcesave sent, file not updated within 10s' }
}

const MAX_IMPORT_BYTES = 200 * 1024 * 1024

async function handleAppApi(request: Request, url: URL): Promise<Response | null> {
  const p = url.pathname
  if (p === '/api/docs') {
    return Response.json({ docs: await listDocs(20) })
  }
  if (p === '/api/import' && request.method === 'POST') {
    try {
      const len = Number(request.headers.get('content-length') || '0')
      if (len > MAX_IMPORT_BYTES) return Response.json({ error: '文件太大（上限 200 MB）' }, { status: 413 })
      const data = new Uint8Array(await request.arrayBuffer())
      if (data.length > MAX_IMPORT_BYTES) return Response.json({ error: '文件太大（上限 200 MB）' }, { status: 413 })
      return Response.json(await importDocument(url.searchParams.get('name') || '', data))
    } catch (err) {
      return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 })
    }
  }
  if (p === '/api/peer') {
    const win = cleanWin(url.searchParams.get('win'))
    if (!win) return Response.json({ error: 'missing win' }, { status: 400 })
    try {
      writePeer(win, {
        role: url.searchParams.get('role') === 'host' ? 'host' : 'editor',
        key: (url.searchParams.get('key') || '').slice(0, 200),
        backendPid: process.pid,
      })
    } catch (err) {
      return Response.json({ error: String(err) }, { status: 500 })
    }
    return Response.json({ ok: true })
  }
  if (p === '/api/peers') {
    const win = cleanWin(url.searchParams.get('win'))
    return Response.json({ owned: ownsDocService(), others: otherEditors(win) })
  }
  if (p === '/api/flush') {
    const key = url.searchParams.get('key') || ''
    if (!key) return Response.json({ error: 'missing key' }, { status: 400 })
    try {
      return Response.json(await flushDocument(key))
    } catch (err) {
      return Response.json(
        { error: -1, saved: false, message: err instanceof Error ? err.message : String(err) },
        { status: 502 },
      )
    }
  }
  if (p === '/api/diag' && request.method === 'POST') {
    const text = (await request.text()).slice(0, 20_000)
    console.log('[oo-diag] ' + text)
    try {
      mkdirSync(path.join(DATA_ROOT, 'ds-logs'), { recursive: true })
      writeFileSync(path.join(DATA_ROOT, 'ds-logs', 'diag.log'), new Date().toISOString() + ' ' + text + '\n', { flag: 'a' })
    } catch {
      // ignore
    }
    return Response.json({ ok: true })
  }
  return null
}

// Shown in the window that owns DocService after the user closed it while
// other windows were still open (dopame-ui.js becomeHost). It keeps this
// sandbox, and DocService with it, alive and closes itself once the last
// editor window has gone and saved.
const HOST_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>ONLYOFFICE 文档服务</title>
<style>body{margin:24px;font:14px/1.6 system-ui,sans-serif;color:#1f1d26;background:#f6f5fa}button{height:30px;padding:0 12px;border:0;border-radius:8px;background:#5b4bdb;color:#fff;cursor:pointer}</style>
</head><body>
<h3>这个窗口正在为其他 ONLYOFFICE 窗口保持文档服务</h3>
<p>其他窗口全部关闭后，它会保存文档并自动关闭。请不要手动关闭它。</p>
<p id="s">正在检查其他窗口…</p>
<p><button id="back" type="button">在这里重新打开文档</button></p>
<script>
(function () {
  var q = new URLSearchParams(location.search);
  var win = q.get('win') || 'host';
  var key = q.get('key') || '';
  var s = document.getElementById('s');
  var self = null;
  var empty = 0;
  var stopped = false;
  document.getElementById('back').addEventListener('click', function () { stopped = true; location.replace('/'); });
  import('acde:window').then(function (m) {
    self = m.window || m.default;
    // hide() does not stick on this platform; minimize does, but not while
    // the window is still coming up, so try again a few times.
    [0, 600, 1500, 3000, 6000].forEach(function (ms) {
      setTimeout(function () {
        try {
          if (!self || self.state === 'minimized') return;
          if (self.minimize) Promise.resolve(self.minimize()).catch(function () {});
          else if (self.hide) self.hide();
        } catch (e) {}
      }, ms);
    });
  }).catch(function () {});
  function finish() {
    s.textContent = '正在保存并关闭…';
    var f = key ? fetch('/api/flush?key=' + encodeURIComponent(key), { method: 'POST' }).catch(function () {}) : Promise.resolve();
    f.then(function () {
      try { if (self && self.close) { self.close(); return; } } catch (e) {}
      try { window.close(); } catch (e) {}
    });
  }
  function tick() {
    if (stopped) return;
    fetch('/api/peer?win=' + encodeURIComponent(win) + '&role=host', { method: 'POST' }).catch(function () {});
    fetch('/api/peers?win=' + encodeURIComponent(win)).then(function (r) { return r.json(); }).then(function (p) {
      empty = p && p.others > 0 ? 0 : empty + 1;
      s.textContent = '仍在编辑的其他窗口：' + (p ? p.others : '?');
    }, function () { empty++; }).then(function () {
      // Three empty checks (about 9 s) also give DocService time to send
      // the final save of the last window.
      if (empty >= 3) finish();
      else setTimeout(tick, 3000);
    });
  }
  tick();
})();
</script>
</body></html>`

const STATIC_PREFIXES = [
  '/web-apps',
  '/sdkjs',
  '/sdkjs-plugins',
  '/fonts',
  '/dictionaries',
  '/document-templates',
  '/core-fonts',
]

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf': 'application/pdf',
}

function safeJoin(root: string, urlPath: string): string | null {
  const decoded = decodeURIComponent(urlPath.split('?')[0])
  const rel = decoded.replace(/^\/+/, '')
  const full = path.resolve(root, rel)
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep
  if (full !== root && !full.startsWith(rootWithSep)) return null
  return full
}

const EDITOR_MAIN_PREFIXES = [
  '/web-apps/apps/documenteditor/main',
  '/web-apps/apps/spreadsheeteditor/main',
  '/web-apps/apps/presentationeditor/main',
  '/web-apps/apps/pdfeditor/main',
]

function editorPrefixFromRequest(request: Request): string | null {
  const refs = [request.headers.get('referer'), request.headers.get('referrer'), request.url]
  for (const r of refs) {
    if (!r) continue
    try {
      const t = (new URL(r).searchParams.get('fileType') || '').toLowerCase()
      if (/^(xls|xlsx|ods|csv|tsv|xlsm|xlt|xltx|xlsb)$/.test(t)) return '/web-apps/apps/spreadsheeteditor/main'
      if (/^(pps|ppsx|ppt|pptx|odp|pot|potx|pptm|ppsm)$/.test(t)) return '/web-apps/apps/presentationeditor/main'
      if (/^(pdf|djvu|xps|oxps)$/.test(t)) return '/web-apps/apps/pdfeditor/main'
      if (t) return '/web-apps/apps/documenteditor/main'
    } catch {
      // ignore bad URL
    }
  }
  return null
}

const localeMergeCache = new Map<string, string>()

async function serveMergedLocale(fileName: string): Promise<Response | null> {
  if (!/^[\w.-]+$/.test(fileName)) return null
  const cached = localeMergeCache.get(fileName)
  if (cached) {
    return new Response(cached, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' },
    })
  }
  const merged: Record<string, unknown> = {}
  let found = false
  for (const base of EDITOR_MAIN_PREFIXES) {
    const fp = safeJoin(DS_ROOT, base + '/locale/' + fileName)
    if (!fp) continue
    try {
      Object.assign(merged, JSON.parse(await readFile(fp, 'utf8')) as Record<string, unknown>)
      found = true
    } catch {
      // this editor has no such locale file
    }
  }
  if (!found) return null
  const body = JSON.stringify(merged)
  localeMergeCache.set(fileName, body)
  return new Response(body, {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' },
  })
}

function aliasCandidates(urlPath: string, prefer?: string | null): string[] {
  const p = urlPath.split('?')[0]
  const out: string[] = []
  if (p.startsWith('/locale/') || p.startsWith('/resources/') || p === '/app.js' || p.startsWith('/ie/')) {
    const prefixes = prefer
      ? [prefer, ...EDITOR_MAIN_PREFIXES.filter((b) => b !== prefer)]
      : EDITOR_MAIN_PREFIXES
    for (const base of prefixes) out.push(base + p)
  }
  if (p.startsWith('/common/')) out.push('/web-apps/apps' + p)
  if (p.startsWith('/vendor/')) out.push('/web-apps' + p)
  return out
}

function rewriteCssUrls(css: string, cssUrlPath: string): string {
  const baseDir = cssUrlPath.replace(/[^/]+$/, '')
  return css.replace(/url\((['"]?)([^'")]+)\1\)/gi, (m, q, val) => {
    const v = String(val).trim()
    if (!v || /^(?:data:|https?:|blob:|#)/i.test(v) || v.startsWith('/')) return m
    return `url(${q}${resolveAgainst(baseDir, v)}${q})`
  })
}

async function serveFile(filePath: string, urlPath?: string): Promise<Response> {
  try {
    const st = await stat(filePath)
    if (st.isDirectory()) return new Response('not found', { status: 404 })
    const ext = path.extname(filePath).toLowerCase()
    if (ext === '.css' && urlPath) {
      const css = rewriteCssUrls(await readFile(filePath, 'utf8'), urlPath)
      return new Response(css, {
        headers: { 'content-type': MIME[ext], 'cache-control': 'no-cache' },
      })
    }
    const data = await readFile(filePath)
    return new Response(data, {
      headers: {
        'content-type': MIME[ext] || 'application/octet-stream',
        'cache-control': 'no-cache',
      },
    })
  } catch {
    return new Response('not found', { status: 404 })
  }
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const p = url.pathname

    if (p === '/' || p === '/index.html') {
      // Document navigations to other paths may be sent to 80.sock, not the
      // app backend port. Serve the editor as the entry page `/` instead.
      // Without a query (dock icon, reopen) use the document opened last.
      const lastDoc = url.search ? null : readLastDoc()
      const fileType = (url.searchParams.get('fileType') || lastDoc?.fileType || 'docx').toLowerCase()
      const kind = editorKindFromFileType(fileType)
      const filePath = safeJoin(DS_ROOT, kind.path)
      if (!filePath) return new Response('not found', { status: 404 })
      try {
        const baseHref = kind.path.replace(/index\.html$/, '')
        const html = injectEditorHtml(await readFile(filePath, 'utf8'), baseHref, { kind: kind.type, lastDoc })
        return new Response(html, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
        })
      } catch {
        return new Response('not found', { status: 404 })
      }
    }

    if (p === '/api/health') {
      try {
        await dsReady()
      } catch (err) {
        return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 503 })
      }
      const ds = getDocServiceTarget()
      const diag = getDocServiceDiagnostics({ deep: url.searchParams.get('deep') === '1' })
      return Response.json({
        ok: true,
        version: '10.0.0-169',
        dsRoot: DS_ROOT,
        workRoot: WORK_ROOT,
        backendPid: process.pid,
        reusedDocService: diag.reused,
        ownedDocService: diag.ownedDocService,
        ownedCallbackGateway: diag.ownedCallbackGateway,
        runtimeRoot: diag.runtimeRoot,
        docService: {
          mode: ds.mode,
          origin: ds.origin,
          socket: ds.socket || null,
          pid: ds.pid || null,
          reused: !!ds.reused,
          owned: !!ds.owned,
        },
        sockets: {
          docService: diag.docServiceSocket,
          callback: diag.callbackSocket,
        },
        pidFile: { pid: diag.pidFilePid, alive: diag.pidFileAlive },
        socketListeners: diag.socketListeners,
        recentEditorSessions,
        rememberedKeys: listRememberedKeys(),
        at: new Date().toISOString(),
      })
    }

    if (p === '/api/editor-config') {
      try {
        return Response.json(await editorConfig(url))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        console.error('[oo] editor-config failed:', msg)
        return Response.json(
          { error: `${msg}（日志：${path.join(DATA_ROOT, 'ds-logs', 'docservice.out')}）` },
          { status: 503 },
        )
      }
    }

    const api = await handleAppApi(request, url)
    if (api) return api

    if (p === '/host') {
      return new Response(HOST_PAGE, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
      })
    }

    if (p === '/api/forcesave') {
      const key = url.searchParams.get('key') || ''
      if (!key) return Response.json({ error: 'missing key' }, { status: 400 })
      try {
        await dsReady()
        const res = await docServiceFetch('/command', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ c: 'forcesave', key }),
        })
        const text = await res.text()
        return new Response(text, {
          status: res.status,
          headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return Response.json({ error: msg }, { status: 502 })
      }
    }

    if (p === '/open') {
      const fileType = (url.searchParams.get('fileType') || 'docx').toLowerCase()
      const kind = editorKindFromFileType(fileType)
      const dest = new URL(kind.path, url.origin)
      dest.searchParams.set('_dc', '10.0.0-169')
      dest.searchParams.set('lang', url.searchParams.get('lang') || 'zh-CN')
      dest.searchParams.set('customer', 'ONLYOFFICE')
      dest.searchParams.set('type', 'desktop')
      dest.searchParams.set('frameEditorId', 'editor')
      dest.searchParams.set('isForm', 'false')
      dest.searchParams.set('parentOrigin', url.origin)
      dest.searchParams.set('fileType', fileType)
      return Response.redirect(dest.toString(), 302)
    }

    if (p === '/callback') {
      let body: unknown = null
      try {
        const text = await request.text()
        body = text ? JSON.parse(text) : null
      } catch {
        body = null
      }
      const result = await handleCallbackBody(body)
      return Response.json({ error: result.error })
    }

    if (p === '/cache/files' || p.startsWith('/cache/files/')) {
      const cached = await serveCacheFile(p)
      if (cached) return cached
    }

    if (
      p === '/doc' ||
      DOC_PROXY_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix) || p.toLowerCase().startsWith(prefix))
    ) {
      try {
        return await proxyDocService(request, url)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return new Response('docservice proxy error: ' + msg, { status: 502 })
      }
    }

    if (p.startsWith('/files/') || p.startsWith('/doc-store/')) {
      const name = path.basename(p)
      const stored = path.join(getDocsRoot(), name)
      const res = await serveFile(stored)
      if (res.status !== 404) return res
      if (name === 'new.docx' || name === 'new.xlsx' || name === 'new.pptx') {
        return serveFile(path.join(DS_ROOT, 'document-templates', 'new', 'default', name))
      }
      return res
    }

    if (STATIC_PREFIXES.some((prefix) => p === prefix || p.startsWith(prefix + '/'))) {
      const filePath = safeJoin(DS_ROOT, p)
      if (!filePath) return new Response('forbidden', { status: 403 })
      if (EDITOR_INDEX_PATHS.has(p)) {
        try {
          const kindType = p.includes('spreadsheeteditor')
            ? 'cell'
            : p.includes('presentationeditor')
              ? 'slide'
              : p.includes('pdfeditor')
                ? 'pdf'
                : 'word'
          const html = injectEditorHtml(await readFile(filePath, 'utf8'), undefined, { kind: kindType, lastDoc: null })
          return new Response(html, {
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
          })
        } catch {
          return new Response('not found', { status: 404 })
        }
      }
      return serveFile(filePath, p)
    }

    if (p.startsWith('/locale/') && p.endsWith('.json')) {
      const merged = await serveMergedLocale(p.slice('/locale/'.length))
      if (merged) return merged
    }

    for (const candidate of aliasCandidates(p, editorPrefixFromRequest(request))) {
      const filePath = safeJoin(DS_ROOT, candidate)
      if (!filePath) continue
      const res = await serveFile(filePath, candidate)
      if (res.status !== 404) return res
    }

    return new Response('not found', { status: 404 })
  },
}
