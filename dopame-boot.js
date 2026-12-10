// Injected first into every editor page (see server.ts injectEditorHtml).
// Runs before any ONLYOFFICE script. Plain ES2017, no modules: it is inlined
// into a classic script element.
(function () {
  if (window.__dopameEditorBoot) return;
  window.__dopameEditorBoot = true;
  var init = window.__dopameInit || {};

  // ---------------------------------------------------------------- reopen
  // Started without a query (dock icon, acdes open): reopen the document that
  // was open last instead of always work.docx. The server picked the editor
  // for that type and passed it in __dopameInit.lastDoc.
  if (init.lastDoc && !location.search) {
    try {
      history.replaceState(null, '', '/?fileType=' + encodeURIComponent(init.lastDoc.fileType) +
        '&id=' + encodeURIComponent(init.lastDoc.id));
      window.__dopameFromLastDoc = true;
    } catch (e) {}
  }

  // ------------------------------------------------------------- diagnostics
  // Sent to /api/diag and logged by the backend as [oo-diag] (journal), so a
  // VM run shows what this webview supports without devtools.
  var diag = { ua: navigator.userAgent, probes: {}, events: [], errors: [] };
  window.__dopameDiag = diag;
  function sendDiag(tag) {
    try {
      diag.tag = tag;
      diag.href = location.pathname + location.search;
      fetch('/api/diag', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(diag) }).catch(function () {});
    } catch (e) {}
  }
  window.__dopameSendDiag = sendDiag;
  window.addEventListener('error', function (ev) {
    if (diag.errors.length < 20) diag.errors.push(String(ev && ev.message) + ' @' + (ev && ev.filename) + ':' + (ev && ev.lineno));
  });
  ['pointerdown', 'mousedown', 'mouseup', 'click'].forEach(function (type) {
    window.addEventListener(type, function (ev) {
      if (diag.events.length >= 60) return;
      var t = ev.target || {};
      diag.events.push({
        type: type,
        ts: Math.round(performance.now()),
        which: ev.which,
        button: ev.button,
        buttons: ev.buttons,
        trusted: ev.isTrusted,
        tag: t.tagName,
        cls: String(t.className && t.className.baseVal !== undefined ? t.className.baseVal : t.className || '').slice(0, 60)
      });
    }, true);
  });
  setTimeout(function () { sendDiag('boot+25s'); }, 25000);
  setTimeout(function () { sendDiag('boot+120s'); }, 120000);

  // ------------------------------------------------------- DOM compat fixes
  // ONLYOFFICE reads element.attributes['result'] (alert OK / Enter / Space,
  // Window.js:600) and element.attributes['format'] (File > Download As).
  // In this webview the named lookup returned undefined: the alert threw and
  // grayed the editor, and Download As did nothing.
  function probeAttrs() {
    try {
      var el = document.createElement('i');
      el.setAttribute('result', 'ok');
      var a = el.attributes['result'];
      return !!(a && a.value === 'ok');
    } catch (e) {
      return false;
    }
  }
  diag.probes.attrNamedAccess = probeAttrs();
  if (!diag.probes.attrNamedAccess) {
    try {
      var desc = Object.getOwnPropertyDescriptor(Element.prototype, 'attributes');
      if (desc && desc.get && typeof Proxy === 'function') {
        var origGet = desc.get;
        Object.defineProperty(Element.prototype, 'attributes', {
          configurable: true,
          enumerable: desc.enumerable,
          get: function () {
            var map = origGet.call(this);
            if (!map) return map;
            return new Proxy(map, {
              get: function (t, k) {
                if (typeof k === 'string' && !(k in t) && typeof t.getNamedItem === 'function') {
                  var a = t.getNamedItem(k);
                  if (a) return a;
                }
                var v = Reflect.get(t, k, t);
                return typeof v === 'function' ? v.bind(t) : v;
              }
            });
          }
        });
        diag.probes.attrPolyfill = probeAttrs();
        if (!diag.probes.attrPolyfill) Object.defineProperty(Element.prototype, 'attributes', desc);
      } else {
        diag.probes.attrPolyfill = 'no-prototype-getter';
      }
    } catch (e) {
      diag.probes.attrPolyfill = 'error: ' + (e && e.message);
    }
  }
  // Button.js / Menu.js only act when e.which == 1; jQuery 4 copies which
  // from the native event, so a webview without MouseEvent.which kills every
  // toolbar dropdown.
  try {
    var me = new MouseEvent('mousedown', { button: 0 });
    diag.probes.mouseWhich = me.which;
    if (me.which !== 1) {
      Object.defineProperty(MouseEvent.prototype, 'which', {
        configurable: true,
        get: function () { return typeof this.button === 'number' ? this.button + 1 : 0; }
      });
      diag.probes.whichPolyfill = new MouseEvent('mousedown', { button: 0 }).which;
    }
  } catch (e) {
    diag.probes.mouseWhich = 'error: ' + (e && e.message);
  }

  // Hit testing. The Dopame webview hit-tests an absolutely positioned
  // ::before / ::after above its parent's in-flow children even where they
  // are painted on top (Chrome puts the later positioned children above it).
  // The toolbar's rounded background is such a layer: every click on the
  // font, size, style, table and image dropdowns landed on
  // section.box-controls instead, so none of them opened (CES 2026-12-10,
  // elementFromPoint inside the toolbar returned the section itself).
  // Decorative layers never need clicks: let them through. Fixed rule for
  // the known one, plus a scan for others in dialogs and the other editors.
  var HIT_STYLE_ID = 'oo-hit-fix';
  diag.probes.hitFix = [];
  function ensureHitStyle() {
    if (document.getElementById(HIT_STYLE_ID) || !document.head) return;
    var st = document.createElement('style');
    st.id = HIT_STYLE_ID;
    st.textContent =
      'section.box-controls::before,section.box-controls::after{pointer-events:none!important}' +
      '[data-oo-pe~="b"]::before,[data-oo-pe~="a"]::after{pointer-events:none!important}' +
      // Floated dialog buttons inside a padded footer only hit-test on their
      // lower part in the Dopame renderer; a stacking context fixes it.
      '.asc-window .footer>.btn,.asc-window .footer>button{position:relative;z-index:1}';
    document.head.appendChild(st);
  }
  function blocksChildren(el, pseudo) {
    var c = getComputedStyle(el, pseudo);
    if (!c || !c.content || c.content === 'none' || c.content === 'normal') return false;
    if (c.pointerEvents === 'none') return false;
    if (c.position !== 'absolute' && c.position !== 'fixed') return false;
    var w = parseFloat(c.width) || 0, h = parseFloat(c.height) || 0;
    return w * h >= 400;
  }
  function scanHits(root) {
    try {
      ensureHitStyle();
      var list = (root && root.querySelectorAll) ? root.querySelectorAll('*') : [];
      var els = root && root.nodeType === 1 ? [root].concat(Array.prototype.slice.call(list)) : Array.prototype.slice.call(list);
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        if (!el.firstElementChild) continue; // only layers that sit over child elements
        var mark = el.getAttribute('data-oo-pe') || '';
        if (mark.indexOf('b') < 0 && blocksChildren(el, '::before')) mark += ' b';
        if (mark.indexOf('a') < 0 && blocksChildren(el, '::after')) mark += ' a';
        if (mark && mark !== (el.getAttribute('data-oo-pe') || '')) {
          el.setAttribute('data-oo-pe', mark.trim());
          if (diag.probes.hitFix.length < 20) {
            diag.probes.hitFix.push(el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') +
              (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : '') +
              ':' + mark.trim());
          }
        }
      }
    } catch (e) {
      diag.probes.hitFixError = String(e && e.message);
    }
  }
  // Lost mouseup. On the table size grid (Insert > Table) the webview sent
  // mouseup/click to <html> at the screen origin (clientX 0, clientY -74 =
  // minus the page's offset) instead of where the button went down, so the
  // grid never saw its click and no table was inserted (CES 2026-12-10).
  // A release outside the page right after a press inside it is repaired:
  // replayed on the pressed element at the press position.
  diag.probes.mouseupRepair = 0;
  try {
    var lastDown = null;
    var replaying = false;
    var offPage = function (e) {
      return !replaying && lastDown && e.clientX <= 0 && e.clientY < 0 &&
        (Date.now() - lastDown.at) < 1500 && lastDown.el && lastDown.el.isConnected;
    };
    var bogus = function (e) {
      return offPage(e) && e.target === document.documentElement;
    };
    // The same jump also sends mousemove / mouseout (jQuery's mouseleave) at
    // the screen origin first; the grid treats that as leaving and resets to
    // 0 x 0, and inserting a 0 x 0 table crashed sdkjs ("reading 'zB'").
    // Swallow those too while the press is being repaired.
    ['mousemove', 'mouseout', 'mouseover', 'mouseleave', 'mouseenter',
     'pointermove', 'pointerout', 'pointerover', 'pointerleave', 'pointerenter'].forEach(function (type) {
      window.addEventListener(type, function (e) {
        if (offPage(e)) e.stopImmediatePropagation();
      }, true);
    });
    var replay = function (type, e) {
      var init = {
        bubbles: true, cancelable: true, view: window, detail: type === 'click' ? 1 : 0,
        clientX: lastDown.x, clientY: lastDown.y, screenX: lastDown.sx, screenY: lastDown.sy,
        button: e.button, buttons: 0, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey
      };
      replaying = true;
      try { lastDown.el.dispatchEvent(new MouseEvent(type, init)); } finally { replaying = false; }
    };
    window.addEventListener('mousedown', function (e) {
      if (replaying) return;
      lastDown = { el: e.target, x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY, at: Date.now() };
    }, true);
    window.addEventListener('mouseup', function (e) {
      if (!bogus(e)) return;
      e.stopImmediatePropagation();
      replay('mouseup', e);
      lastDown.repairedUp = true;
      diag.probes.mouseupRepair++;
    }, true);
    window.addEventListener('click', function (e) {
      if (!bogus(e) || !lastDown.repairedUp) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      replay('click', e);
      lastDown = null;
    }, true);
  } catch (e) {
    diag.probes.mouseupRepair = 'error: ' + (e && e.message);
  }

  try {
    if (document.head) ensureHitStyle();
    else document.addEventListener('DOMContentLoaded', ensureHitStyle);
    var hitTimer = null, pending = [];
    var flush = function () {
      hitTimer = null;
      var roots = pending; pending = [];
      for (var i = 0; i < roots.length; i++) if (roots[i].isConnected) scanHits(roots[i]);
    };
    var startObserver = function () {
      scanHits(document.body);
      new MutationObserver(function (ms) {
        for (var i = 0; i < ms.length; i++) {
          for (var j = 0; j < ms[i].addedNodes.length; j++) {
            var n = ms[i].addedNodes[j];
            if (n.nodeType === 1 && pending.length < 200) pending.push(n);
          }
        }
        if (pending.length && !hitTimer) hitTimer = setTimeout(flush, 400);
      }).observe(document.body, { childList: true, subtree: true });
      // Editor chrome is built in steps after load.
      setTimeout(function () { scanHits(document.body); }, 3000);
      setTimeout(function () { scanHits(document.body); }, 15000);
    };
    if (document.body) startObserver();
    else document.addEventListener('DOMContentLoaded', startObserver);
  } catch (e) {
    diag.probes.hitFixError = String(e && e.message);
  }

  // Per-element fallback for the alert buttons: give the attribute map a
  // named property, independent of the prototype polyfill above.
  function fixAttr(el, name) {
    try {
      if (!el || el.getAttribute(name) == null) return;
      var map = el.attributes;
      if (map && map[name]) return;
      Object.defineProperty(map, name, { configurable: true, value: el.getAttributeNode(name) });
    } catch (e) {}
  }
  function patchAlert() {
    if (!window.Common || !Common.UI || typeof Common.UI.alert !== 'function' || Common.UI.alert.__dopame) return;
    var orig = Common.UI.alert;
    var wrapped = function () {
      var win = orig.apply(this, arguments);
      try {
        var $w = win && win.$window;
        if ($w && $w.find) $w.find('.dlg-btn').each(function (_i, el) { fixAttr(el, 'result'); });
      } catch (e) {}
      return win;
    };
    wrapped.__dopame = true;
    Common.UI.alert = wrapped;
  }
  // File > Download As / Save Copy As: same lookup, read with getAttribute.
  function patchSaveAs() {
    ['DE', 'SSE', 'PE', 'PDFE', 'VE'].forEach(function (ns) {
      var N = window[ns];
      var P = N && N.Views && N.Views.FileMenuPanels;
      if (!P) return;
      ['ViewSaveAs', 'ViewSaveCopy'].forEach(function (v) {
        var C = P[v];
        if (!C || !C.prototype || C.prototype.__dopameFmt) return;
        C.prototype.onFormatClick = function (e) {
          var el = e && e.currentTarget;
          if (!el || !this.menu) return;
          var type = el.getAttribute('format');
          if (type == null) return;
          var fmt = type ? parseInt(type, 10) : undefined;
          if (v === 'ViewSaveCopy') {
            var ext = el.getAttribute('format-ext');
            if (ext == null) return;
            this.menu.fireEvent('saveas:format', [this.menu, fmt, ext]);
          } else {
            this.menu.fireEvent('saveas:format', [this.menu, fmt]);
          }
        };
        C.prototype.__dopameFmt = true;
      });
    });
  }

  // ---------------------------------------------------------------- toasts
  function toast(text, ms) {
    try {
      var box = document.getElementById('dopame-toast');
      if (!box) {
        box = document.createElement('div');
        box.id = 'dopame-toast';
        box.style.cssText = 'position:fixed;z-index:2147483647;left:50%;bottom:64px;transform:translateX(-50%);max-width:70%;padding:8px 14px;border-radius:8px;background:#222;color:#fff;font:13px/1.5 system-ui,sans-serif;box-shadow:0 2px 10px rgba(0,0,0,.3);white-space:pre-wrap;';
        (document.body || document.documentElement).appendChild(box);
      }
      box.textContent = text;
      box.style.display = 'block';
      clearTimeout(box.__t);
      box.__t = setTimeout(function () { box.style.display = 'none'; }, ms || 5000);
    } catch (e) {}
  }
  window.__dopameToast = toast;

  function banner(text) {
    try {
      var b = document.getElementById('dopame-banner');
      if (!b) {
        b = document.createElement('div');
        b.id = 'dopame-banner';
        b.style.cssText = 'position:fixed;z-index:2147483647;left:0;right:0;top:0;padding:12px 16px;background:#b3261e;color:#fff;font:14px/1.5 system-ui,sans-serif;white-space:pre-wrap;';
        (document.body || document.documentElement).appendChild(b);
      }
      b.textContent = text;
    } catch (e) {}
  }
  window.__dopameBanner = banner;

  // -------------------------------------------------------------- download
  // sdkjs downloads through a hidden <iframe src=cache-url> (AscCommon.getFile),
  // which the Dopame webview neither routes to the backend nor turns into a
  // save dialog. Fetch the bytes here and write them with acde:fs.
  function fileNameFromUrl(url) {
    try {
      var u = new URL(url, location.href);
      var f = u.searchParams.get('filename');
      if (f) return f;
      var parts = u.pathname.split('/');
      return decodeURIComponent(parts[parts.length - 1] || 'download');
    } catch (e) {
      return 'download';
    }
  }
  function writeToPlace(fs, name, bytes) {
    return fs.roots().then(function (roots) {
      function pick(place) {
        return roots.filter(function (x) {
          return x && x.mode === 'writable' && (x.place === place || x.id === place || (place === 'downloads' && x.source === 'downloads'));
        })[0];
      }
      var root = pick('downloads') || pick('documents');
      if (!root) throw new Error('没有可写的下载或文档目录');
      var dot = name.lastIndexOf('.');
      var stem = dot > 0 ? name.slice(0, dot) : name;
      var ext = dot > 0 ? name.slice(dot) : '';
      function attempt(i) {
        var n = i ? stem + ' (' + i + ')' + ext : name;
        return fs.writeFile(root.id, n, bytes, { create: 'new' }).then(function () {
          return (root.path || root.label || root.id) + '/' + n;
        }, function (err) {
          if (i < 20) return attempt(i + 1);
          throw err;
        });
      }
      return attempt(0);
    });
  }
  function saveBytes(name, bytes) {
    return import('acde:fs').then(function (m) {
      var fs = m.fs || m.default;
      if (!fs) throw new Error('acde:fs 不可用');
      if (typeof fs.choose === 'function') {
        return fs.choose({ kind: 'save', name: name, title: '保存 ' + name }).then(function (r) {
          if (!r || !r.paths || !r.paths.length) return null;
          var p = r.paths[0];
          return fs.locate(p).then(function (loc) {
            return fs.writeFile(loc.root, loc.path, bytes, { create: 'always' });
          }).then(function () { return p; });
        }, function () {
          return writeToPlace(fs, name, bytes);
        });
      }
      return writeToPlace(fs, name, bytes);
    });
  }
  function dopameDownload(url) {
    var name = fileNameFromUrl(url);
    toast('正在准备 ' + name + ' …', 20000);
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.arrayBuffer();
    }).then(function (buf) {
      return saveBytes(name, new Uint8Array(buf));
    }).then(function (where) {
      toast(where ? '已保存到 ' + where : '已取消保存', 6000);
    });
  }
  window.__dopameDownload = dopameDownload;
  function patchGetFile() {
    if (!window.AscCommon || typeof AscCommon.getFile !== 'function' || AscCommon.getFile.__dopame) return;
    var orig = AscCommon.getFile;
    var wrapped = function (url) {
      dopameDownload(url).catch(function (err) {
        toast('保存到本机失败：' + (err && err.message ? err.message : err) + '\n改用浏览器下载', 8000);
        try { orig(url); } catch (e) {}
      });
    };
    wrapped.__dopame = true;
    AscCommon.getFile = wrapped;
  }

  // ------------------------------------------------- editor namespace repair
  // Do not set AscNotLoadAllScript here: the min SDK calls pbk() to load
  // the companion sdk-all.js. The flag means "already loaded" (DocsAPI
  // preload). Setting it early skips sdk-all.js and the grid never starts.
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
  function repairEditorNS() {
    var q = '';
    try { q = (new URLSearchParams(location.search).get('fileType') || 'docx').toLowerCase(); } catch (e) { q = 'docx'; }
    var keep = /^(xls|xlsx|ods|csv|tsv|xlsm|xlt|xltx|xlsb)$/.test(q) ? 'SSE'
      : /^(pps|ppsx|ppt|pptx|odp|pot|potx|pptm|ppsm)$/.test(q) ? 'PE'
        : /^(pdf|djvu|xps|oxps)$/.test(q) ? 'PDFE' : 'DE';
    ['DE', 'PE', 'SSE', 'PDFE', 'VE'].forEach(function (n) {
      if (n === keep) return;
      var a = window[n];
      if (a && typeof a.getController !== 'function') {
        try { delete window[n]; } catch (err) { window[n] = undefined; }
      }
    });
  }
  function patchUpdateHint() {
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
  function patchMenuItem() {
    if (!window.Common || !Common.UI || !Common.UI.MenuItem || !Common.UI.MenuItem.prototype) return;
    if (Common.UI.MenuItem.prototype.__dopameCaptionPatched) return;
    Common.UI.MenuItem.prototype.setCaption = function (caption) {
      this.caption = caption;
      if (!this.rendered || !this.cmpEl) return this;
      var node = this.cmpEl.find('> a').contents().last()[0];
      if (node) node.textContent = caption == null ? '' : caption;
      return this;
    };
    Common.UI.MenuItem.prototype.__dopameCaptionPatched = true;
  }
  function patchAll() {
    repairEditorNS();
    patchUpdateHint();
    patchMenuItem();
    patchAlert();
    patchSaveAs();
    patchGetFile();
  }
  patchAll();
  // The app and sdk-all load over tens of seconds on slow machines; keep
  // patching until everything that is patched has appeared (or 3 minutes).
  var repairTimer = setInterval(function () {
    patchAll();
    if (window.AscCommon && AscCommon.getFile && AscCommon.getFile.__dopame &&
        window.Common && Common.UI && Common.UI.alert && Common.UI.alert.__dopame &&
        Common.UI.MenuItem && Common.UI.MenuItem.prototype.__dopameCaptionPatched) {
      // namespace repair must still run a little longer while the app starts
      setTimeout(function () { clearInterval(repairTimer); }, 30000);
    }
  }, 50);
  setTimeout(function () { clearInterval(repairTimer); }, 180000);

  // ------------------------------------------------------- URL rewriting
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
    // A static GET at page load (seen: locale/en.json) occasionally never
    // settles in this webview, and the editor waits on it forever with a
    // skeleton. Time those out and retry; the same request then succeeds.
    var staticGet = function (input, initArg) {
      if (typeof input !== 'string' || !window.AbortController) return false;
      if (initArg && ((initArg.method && initArg.method !== 'GET') || initArg.signal)) return false;
      var path;
      try { path = new URL(input, window.location.href); } catch (e) { return false; }
      if (path.origin !== window.location.origin) return false;
      return /^\/(web-apps|sdkjs|fonts)\//.test(path.pathname) && /\.(json|js|css)$/.test(path.pathname);
    };
    var fetchRetry = function (input, initArg, left) {
      var ctl = new AbortController();
      var timer = setTimeout(function () { ctl.abort(); }, 12000);
      var opts = {};
      for (var k in (initArg || {})) opts[k] = initArg[k];
      opts.signal = ctl.signal;
      return _fetch(input, opts).then(function (r) { clearTimeout(timer); return r; }, function (err) {
        clearTimeout(timer);
        if (left > 0 && ctl.signal.aborted) {
          if (diag.errors.length < 20) diag.errors.push('fetch retry ' + input);
          return fetchRetry(input, initArg, left - 1);
        }
        throw err;
      });
    };
    window.fetch = function (input, initArg) {
      if (typeof input === 'string' || (input && typeof input.href === 'string' && !input.headers)) input = rewriteDsUrl(input);
      else if (input && typeof input.url === 'string') input = new Request(rewriteDsUrl(input.url), input);
      if (staticGet(input, initArg)) return fetchRetry(input, initArg, 2);
      return _fetch(input, initArg);
    };
  }
  if (window.XMLHttpRequest) {
    var _open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function () {
      if (arguments.length > 1) arguments[1] = rewriteDsUrl(arguments[1]);
      return _open.apply(this, arguments);
    };
  }

  // ------------------------------------------------------------ config boot
  var sent = false;
  function sendConfig(config) {
    if (sent || !config) return;
    if (config.error) {
      banner('无法打开文档：' + config.error);
      return;
    }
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
    // No per-window forcesave timer (error:4 noise). DocService autoAssembly,
    // customization.forcesave (Ctrl+S), the close-time flush in dopame-ui.js
    // and this beacon remain.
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
    // A query we filled in from last-doc.json is not a deep link: a window
    // opened by "协同" must still wait for its open-document request.
    if (!window.__dopameFromLastDoc &&
        (p.get('key') || (p.get('user') && p.get('user') !== 'tele') || (p.get('id') && p.get('id') !== 'work'))) {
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
      window.__dopameAppReady = true;
      // New windows opened via open-document: wait briefly for the request
      // so we initialize once with the peer user + live key (no default then replace).
      waitForOpenRequest(1000).then(function (doc) {
        applyPendingToSearch(doc);
        return fetch('/api/editor-config' + location.search).then(function (r) {
          return r.json().then(function (j) {
            if (!r.ok && !j.error) j.error = 'HTTP ' + r.status;
            return j;
          });
        });
      }).then(sendConfig).catch(function (err) {
        banner('编辑器启动失败：' + (err && err.message ? err.message : err));
      });
    }
  });
  // Last resort for a load that still stalls: reload once. The flag lives in
  // the query string so it survives the reload without storage APIs.
  setTimeout(function () {
    if (window.__dopameAppReady) return;
    var q = new URLSearchParams(location.search);
    if (q.get('reload') === '1') {
      banner('编辑器加载超时，请关闭窗口后重新打开。');
      return;
    }
    sendDiag('stall-reload');
    q.set('reload', '1');
    setTimeout(function () { location.replace('/?' + q.toString()); }, 300);
  }, 45000);
})();
