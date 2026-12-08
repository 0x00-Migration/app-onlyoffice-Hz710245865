import { writeFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  ensureDocument,
  getDocsRoot,
  handleCallbackBody,
  initDocsStore,
  keyBelongsToDocument,
  listRememberedKeys,
} from './docs-store'
import {
  docServiceFetch,
  ensureDocService,
  getDocServiceDiagnostics,
  getDocServiceTarget,
} from './ds-host'
import { resolveDataRoot, resolveDsRoot, resolveWorkRoot } from './paths'

const DS_ROOT = resolveDsRoot()
const WORK_ROOT = resolveWorkRoot()
initDocsStore(WORK_ROOT)
const dsReady = ensureDocService({ workRoot: WORK_ROOT, dsRoot: DS_ROOT })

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


const SECOND_WINDOW_SCRIPT = `<script>
(function () {
  if (window.__dopameSecondWindow) return;
  window.__dopameSecondWindow = true;
  window.__dopamePendingDoc = window.__dopamePendingDoc || null;
  window.__dopameConfigSent = window.__dopameConfigSent || false;
  window.__dopameResolveOpen = window.__dopameResolveOpen || null;

  function docFromSearch() {
    var p = new URLSearchParams(location.search);
    return {
      fileType: (p.get('fileType') || 'docx').toLowerCase(),
      id: p.get('id') || 'work',
      user: p.get('user') || 'tele',
      key: p.get('key') || ''
    };
  }

  function writeSearch(doc, reload) {
    var cur = docFromSearch();
    var fileType = (doc.fileType || cur.fileType || 'docx').toLowerCase();
    var id = doc.id || cur.id || 'work';
    var user = doc.user || cur.user || 'tele';
    var key = doc.key || cur.key || '';
    var p = new URLSearchParams(location.search);
    p.set('fileType', fileType);
    p.set('id', id);
    p.set('user', user);
    if (key) p.set('key', key); else p.delete('key');
    var next = location.pathname + '?' + p.toString();
    if (reload) location.replace(next);
    else if (location.search !== '?' + p.toString()) history.replaceState(null, '', next);
    return { fileType: fileType, id: id, user: user, key: key };
  }

  function applyDoc(doc) {
    if (!doc) return;
    window.__dopamePendingDoc = doc;
    if (typeof window.__dopameResolveOpen === 'function') {
      var resolve = window.__dopameResolveOpen;
      window.__dopameResolveOpen = null;
      resolve(doc);
      return;
    }
    if (!window.__dopameConfigSent) {
      writeSearch(doc, false);
      return;
    }
    var cur = docFromSearch();
    var fileType = (doc.fileType || cur.fileType || 'docx').toLowerCase();
    var id = doc.id || cur.id || 'work';
    var user = doc.user || cur.user || 'tele';
    var key = doc.key || cur.key || '';
    if (fileType === cur.fileType && id === cur.id && user === cur.user && key === (cur.key || '')) return;
    writeSearch({ fileType: fileType, id: id, user: user, key: key }, true);
  }

  function peerUser(user) {
    return user === 'bob' ? 'alice' : 'bob';
  }

  function setButtonText(text) {
    var btn = document.getElementById('dopame-open-second');
    if (btn) btn.textContent = text;
  }

  var openBusy = false;
  function openSecondWindow() {
    if (openBusy) return;
    openBusy = true;
    setButtonText('正在打开…');
    var cur = docFromSearch();
    var req = {
      kind: 'open-document',
      fileType: cur.fileType,
      id: cur.id,
      user: peerUser(cur.user)
    };
    var liveKey = window.__dopameDocKey || cur.key;
    if (liveKey) req.key = liveKey;
    function ok() { openBusy = false; setButtonText('已打开第二窗口'); }
    function fail(err) {
      openBusy = false;
      var msg = err && err.message ? err.message : String(err);
      setButtonText('开窗失败');
      if (document.title) document.title = document.title + ' | open failed: ' + msg;
    }
    function callOpen(mod, withFlag) {
      var open = mod.open || (mod.apps && mod.apps.open) || mod.default;
      if (typeof open !== 'function') return Promise.reject(new Error('no open()'));
      return withFlag ? open('onlyoffice-docs', req, { newWindow: true }) : open('onlyoffice-docs', req);
    }
    import('acde:open').then(function (m) { return callOpen(m, true); }).then(ok).catch(function () {
      return import('acde:open').then(function (m) { return callOpen(m, false); }).then(ok);
    }).catch(function () {
      return import('acde:apps').then(function (m) { return callOpen(m, true); }).then(ok);
    }).catch(function () {
      return import('acde:apps').then(function (m) { return callOpen(m, false); }).then(ok);
    }).catch(fail);
  }

  function mountButton() {
    if (document.getElementById('dopame-open-second')) return;
    var host = document.body || document.documentElement;
    if (!host) return;
    var btn = document.createElement('button');
    btn.id = 'dopame-open-second';
    btn.type = 'button';
    btn.textContent = '再开一个窗口';
    btn.style.cssText = 'position:fixed;z-index:2147483647;bottom:48px;left:12px;height:28px;padding:0 10px;border:0;border-radius:8px;background:#5b4bdb;color:#fff;font:12px/28px system-ui,sans-serif;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.25);';
    btn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      openSecondWindow();
    }, true);
    host.appendChild(btn);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountButton);
  else mountButton();

  document.addEventListener('keydown', function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === 'N' || ev.key === 'n')) {
      ev.preventDefault();
      ev.stopPropagation();
      openSecondWindow();
    }
  }, true);

  import('acde:window').then(function (m) {
    var self = m.window || m.default;
    if (!self) return;
    if (typeof self.on === 'function') {
      self.on('request', function (request) {
        if (request && request.kind === 'open-document') applyDoc(request);
      });
      if (typeof self.shortcut === 'function') {
        self.shortcut('ctrl+shift+n');
        self.on('shortcut', function (e) {
          if (e && (e.key === 'ctrl+shift+n' || (e.combo && e.combo === 'ctrl+shift+n'))) openSecondWindow();
        });
      }
    }
    if (typeof self.setMenus === 'function') {
      self.setMenus([{
        id: 'collab',
        label: '协同',
        items: [{ id: 'open-second', label: '在新窗口打开同一文档', shortcut: 'ctrl+shift+n', onSelect: openSecondWindow }]
      }]);
    }
  }).catch(function () {});
})();
</script>`


function injectEditorHtml(html: string, baseHref?: string): string {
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
  if (!html.includes('__dopameEditorBoot')) {
    if (html.includes('</head>')) html = html.replace('</head>', EDITOR_BOOT_SCRIPT + '</head>')
    else html = EDITOR_BOOT_SCRIPT + html
  }
  if (!html.includes('__dopameSecondWindow')) {
    if (html.includes('</head>')) html = html.replace('</head>', SECOND_WINDOW_SCRIPT + '</head>')
    else html = SECOND_WINDOW_SCRIPT + html
  }
  return html
}


const EDITOR_INDEX_PATHS = new Set([
  '/web-apps/apps/documenteditor/main/index.html',
  '/web-apps/apps/spreadsheeteditor/main/index.html',
  '/web-apps/apps/presentationeditor/main/index.html',
  '/web-apps/apps/pdfeditor/main/index.html',
])

const EDITOR_BOOT_SCRIPT = `<script>
(function () {
  // Do not set AscNotLoadAllScript here: the min SDK calls pbk() to load
  // the companion sdk-all.js. The flag means "already loaded" (DocsAPI
  // preload). Setting it early skips sdk-all.js and the grid never starts.
  if (window.__dopameEditorBoot) return;
  window.__dopameEditorBoot = true;
  window.parentOrigin = window.parentOrigin || window.location.origin;
  // Shortcuts.js reads Asc.c_oAsc*ShortcutType during LeftMenu render,
  // which can run before sdk-all is loaded. Stub so it does not crash;
  // the real enums overwrite these once the SDK arrives.
  window.Asc = window.Asc || {};
  if (!window.Asc.c_oAscDocumentShortcutType) window.Asc.c_oAscDocumentShortcutType = {};
  if (!window.Asc.c_oAscSpreadsheetShortcutType) window.Asc.c_oAscSpreadsheetShortcutType = {};
  if (!window.Asc.c_oAscPresentationShortcutType) window.Asc.c_oAscPresentationShortcutType = {};
  if (!window.Asc.c_oAscDiagramShortcutType) window.Asc.c_oAscDiagramShortcutType = {};
  // Many common UI files do (window.DE || window.PE || window.SSE).
  // Empty DE/PE stubs (class namespaces) would shadow the real app,
  // apply the wrong locale keys, and crash Toolbar/Header onAppReady.
  function __dopameRepairEditorNS() {
    var q = '';
    try { q = (new URLSearchParams(location.search).get('fileType') || 'docx').toLowerCase(); } catch (e) { q = 'docx'; }
    var keep = /^(xls|xlsx|ods|csv|tsv|xlsm|xlt|xltx|xlsb)$/.test(q) ? 'SSE'
             : /^(pps|ppsx|ppt|pptx|odp|pot|potx|pptm|ppsm)$/.test(q) ? 'PE'
             : /^(pdf|djvu|xps|oxps)$/.test(q) ? 'PDFE' : 'DE';
    ['DE','PE','SSE','PDFE','VE'].forEach(function (n) {
      if (n === keep) return;
      var a = window[n];
      if (a && typeof a.getController !== 'function') {
        try { delete window[n]; } catch (err) { window[n] = undefined; }
      }
    });
  }
  __dopameRepairEditorNS();
  function __dopamePatchUpdateHint() {
    if (!window.Common || !Common.UI || !Common.UI.Button || !Common.UI.Button.prototype) return;
    if (Common.UI.Button.prototype.__dopameHintPatched) return;
    var orig = Common.UI.Button.prototype.updateHint;
    if (typeof orig !== 'function') return;
    Common.UI.Button.prototype.updateHint = function (hint) {
      if (hint == null) hint = '';
      return orig.call(this, hint);
    };
    Common.UI.Button.prototype.__dopameHintPatched = true;
  }
  // MenuItem.setCaption does cmpEl.find('> a').contents().last()[0].textContent
  // and throws if the item is not fully rendered (Spreadsheet Toolbar
  // updateShortcutHints for Subscript/Superscript). That uncaught error
  // is reported as changesError and the client closes the session (status 4).
  function __dopamePatchMenuItem() {
    if (!window.Common || !Common.UI || !Common.UI.MenuItem || !Common.UI.MenuItem.prototype) return;
    if (Common.UI.MenuItem.prototype.__dopameCaptionPatched) return;
    var orig = Common.UI.MenuItem.prototype.setCaption;
    Common.UI.MenuItem.prototype.setCaption = function (caption) {
      this.caption = caption;
      if (!this.rendered || !this.cmpEl) return this;
      var node = this.cmpEl.find('> a').contents().last()[0];
      if (node) node.textContent = caption == null ? '' : caption;
      return this;
    };
    Common.UI.MenuItem.prototype.__dopameCaptionPatched = true;
    void orig;
  }
  __dopamePatchUpdateHint();
  __dopamePatchMenuItem();
  var __dopameRepairTimer = setInterval(function () {
    __dopameRepairEditorNS();
    __dopamePatchUpdateHint();
    __dopamePatchMenuItem();
  }, 20);
  setTimeout(function () { clearInterval(__dopameRepairTimer); }, 30000);
  function rewriteDsUrl(u) {
    if (u && typeof u.href === 'string' && typeof u !== 'string') u = u.href;
    if (typeof u !== 'string') return u;
    try {
      var parsed = new URL(u, window.location.href);
      var host = parsed.hostname;
      var port = parsed.port;
      if (host === 'localhost' || host === '127.0.0.1' || port === '18000' || port === '80') {
        if (port !== '18081') return parsed.pathname + parsed.search + parsed.hash;
      }
    } catch (e) {}
    return u;
  }
  if (window.fetch) {
    var _fetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      if (typeof input === 'string' || (input && typeof input.href === 'string' && !input.headers)) input = rewriteDsUrl(input);
      else if (input && typeof input.url === 'string') input = new Request(rewriteDsUrl(input.url), input);
      return _fetch(input, init);
    };
  }
  if (window.XMLHttpRequest) {
    var _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function () {
      if (arguments.length > 1) arguments[1] = rewriteDsUrl(arguments[1]);
      return _open.apply(this, arguments);
    };
  }
  var sent = false;
  function sendConfig(config) {
    if (sent || !config) return;
    sent = true;
    window.__dopameConfigSent = true;
    var origin = window.location.origin;
    if (config.editorConfig) {
      window.postMessage(JSON.stringify({ command: 'init', data: { config: config.editorConfig } }), origin);
    }
    if (config.document) {
      if (config.document.key) window.__dopameDocKey = config.document.key;
      window.postMessage(JSON.stringify({ command: 'openDocument', data: { doc: config.document } }), origin);
    }
    // Do not spam Command Service forcesave every 15s per window (error:4 noise).
    // DocService autoAssembly + explicit save / pagehide beacon remain.
    if (window.__dopameDocKey && !window.__dopamePageHideSave) {
      window.__dopamePageHideSave = true;
      window.addEventListener('pagehide', function () {
        try { navigator.sendBeacon('/api/forcesave?key=' + encodeURIComponent(window.__dopameDocKey)); } catch (e) {}
      });
    }
  }
  function applyPendingToSearch(doc) {
    if (!doc) return;
    var p = new URLSearchParams(location.search);
    if (doc.fileType) p.set('fileType', String(doc.fileType).toLowerCase());
    if (doc.id) p.set('id', doc.id);
    if (doc.user) p.set('user', doc.user);
    if (doc.key) p.set('key', doc.key);
    var q = p.toString();
    if (location.search !== '?' + q) history.replaceState(null, '', location.pathname + '?' + q);
  }
  function waitForOpenRequest(ms) {
    if (window.__dopamePendingDoc) return Promise.resolve(window.__dopamePendingDoc);
    var p = new URLSearchParams(location.search);
    // Explicit deep-link or already carrying a live key: do not delay boot.
    if (p.get('key') || (p.get('user') && p.get('user') !== 'tele') || (p.get('id') && p.get('id') !== 'work')) {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      var done = false;
      window.__dopameResolveOpen = function (doc) {
        if (done) return;
        done = true;
        window.__dopameResolveOpen = null;
        resolve(doc || null);
      };
      setTimeout(function () {
        if (done) return;
        done = true;
        window.__dopameResolveOpen = null;
        resolve(window.__dopamePendingDoc || null);
      }, ms);
    });
  }
  window.addEventListener('message', function (ev) {
    if (ev.origin !== window.location.origin && ev.origin !== window.parentOrigin) return;
    var msg = ev.data;
    if (typeof msg === 'string') {
      try { msg = JSON.parse(msg); } catch (e) { return; }
    }
    if (msg && msg.event === 'onAppReady') {
      // New windows opened via open-document: wait briefly for the request
      // so we initialize once with the peer user + live key (no default then replace).
      waitForOpenRequest(1000).then(function (doc) {
        applyPendingToSearch(doc);
        return fetch('/api/editor-config' + location.search).then(function (r) { return r.json(); });
      }).then(sendConfig).catch(function (err) {
        document.title = 'boot error: ' + (err && err.message ? err.message : err);
      });
    }
  });
})();
</script>`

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
  await dsReady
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
  headers.set('host', url.host || 'acde.local')
  headers.set('x-forwarded-host', url.host || 'acde.local')
  headers.set('x-forwarded-proto', url.protocol.replace(':', '') || 'http')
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
    throw err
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

async function editorConfig(url: URL) {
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
  const user = url.searchParams.get('user') || 'tele'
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
      title: doc.fileName,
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
      },
      user: { id: user, name: user },
    },
  }
}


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
      const fileType = (url.searchParams.get('fileType') || 'docx').toLowerCase()
      const kind = editorKindFromFileType(fileType)
      const filePath = safeJoin(DS_ROOT, kind.path)
      if (!filePath) return new Response('not found', { status: 404 })
      try {
        const baseHref = kind.path.replace(/index\.html$/, '')
        const html = injectEditorHtml(await readFile(filePath, 'utf8'), baseHref)
        return new Response(html, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
        })
      } catch {
        return new Response('not found', { status: 404 })
      }
    }

    if (p === '/api/health') {
      await dsReady
      const ds = getDocServiceTarget()
      const diag = getDocServiceDiagnostics()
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
      return Response.json(await editorConfig(url))
    }

    if (p === '/api/forcesave') {
      const key = url.searchParams.get('key') || ''
      if (!key) return Response.json({ error: 'missing key' }, { status: 400 })
      try {
        await dsReady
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
          const html = injectEditorHtml(await readFile(filePath, 'utf8'))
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
