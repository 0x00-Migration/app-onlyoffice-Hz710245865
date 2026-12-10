// Injected into every editor page after dopame-boot.js (see server.ts).
// App-level UI the editor itself does not have on Dopame: new / import /
// recent documents, a second window on the same document, and saving before
// a window closes. Plain ES2017, inlined into a classic script element.
(function () {
  if (window.__dopameSecondWindow) return;
  window.__dopameSecondWindow = true;
  window.__dopamePendingDoc = window.__dopamePendingDoc || null;
  window.__dopameConfigSent = window.__dopameConfigSent || false;
  window.__dopameResolveOpen = window.__dopameResolveOpen || null;
  var init = window.__dopameInit || {};
  var toast = function (t, ms) { if (window.__dopameToast) window.__dopameToast(t, ms); };

  function kindOf(fileType) {
    var t = String(fileType || 'docx').toLowerCase();
    if (/^(xls|xlsx|ods|csv|tsv|xlsm|xlt|xltx|xlsb)$/.test(t)) return 'cell';
    if (/^(pps|ppsx|ppt|pptx|odp|pot|potx|pptm|ppsm)$/.test(t)) return 'slide';
    if (/^(pdf|djvu|xps|oxps)$/.test(t)) return 'pdf';
    return 'word';
  }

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
    var key = doc.key || '';
    var p = new URLSearchParams();
    p.set('fileType', fileType);
    p.set('id', id);
    p.set('user', user);
    if (key) p.set('key', key);
    var next = '/?' + p.toString();
    if (reload) location.replace(next);
    else if (location.search !== '?' + p.toString()) history.replaceState(null, '', next);
    return { fileType: fileType, id: id, user: user, key: key };
  }

  function applyDoc(doc) {
    if (!doc) return;
    // This page was served for one editor (word/cell/slide). A request for a
    // document of another kind must reload with the right editor; feeding a
    // spreadsheet config to the document editor breaks it.
    if (init.kind && kindOf(doc.fileType) !== init.kind) {
      window.__dopameResolveOpen = null;
      writeSearch(doc, true);
      return;
    }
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

  // Every window is the same Dopame login (tele). Each window still needs
  // its own editor user id, or ONLYOFFICE merges them into one participant;
  // the name says it is tele in another window. (Display name is set by the
  // backend from the id; see server.ts userName().)
  function peerUser() {
    return 'tele-' + Math.random().toString(36).slice(2, 6);
  }

  function currentKey() {
    return window.__dopameDocKey || docFromSearch().key || '';
  }

  // ---------------------------------------------------------------- save
  function withTimeout(promise, ms, fallback) {
    return new Promise(function (resolve) {
      var done = false;
      setTimeout(function () { if (!done) { done = true; resolve(fallback); } }, ms);
      promise.then(function (v) { if (!done) { done = true; resolve(v); } },
        function () { if (!done) { done = true; resolve(fallback); } });
    });
  }
  // Ask DocService to save now and wait until the file on disk is updated.
  function flush(ms) {
    var key = currentKey();
    if (!key) return Promise.resolve(null);
    return withTimeout(fetch('/api/flush?key=' + encodeURIComponent(key), { method: 'POST' }).then(function (r) { return r.json(); }), ms || 10000, null);
  }
  window.__dopameFlush = flush;

  // ------------------------------------------------------------ navigation
  function stamp() {
    var d = new Date();
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  // A full page load restarts this window's backend, and with it the
  // callback socket DocService posts "user left" to when this backend owns
  // it. A callback lost in that gap makes DocService warn every other
  // window ("could not be saved"). So leave the co-editing session first,
  // while the socket is still served, then navigate.
  function leaveEditor() {
    var api = window.editor || (window.Asc && window.Asc.editor);
    try {
      if (api && typeof api.asc_coAuthoringDisconnect === 'function') api.asc_coAuthoringDisconnect();
      else return Promise.resolve();
    } catch (e) { return Promise.resolve(); }
    return new Promise(function (resolve) { setTimeout(resolve, 2000); });
  }
  window.__dopameLeaveEditor = leaveEditor;
  function go(doc) {
    toast('正在保存当前文档…', 15000);
    flush(10000).then(leaveEditor).then(function () {
      writeSearch({ fileType: doc.fileType, id: doc.id, user: docFromSearch().user }, true);
    });
  }
  function newDocument(fileType) {
    var prefix = fileType === 'xlsx' ? 'sheet' : fileType === 'pptx' ? 'slides' : 'doc';
    go({ fileType: fileType, id: prefix + '-' + stamp() });
  }

  var fileInput = null;
  function importLocal() {
    if (!fileInput) {
      fileInput = document.createElement('input');
      fileInput.type = 'file';
      fileInput.accept = '.docx,.xlsx,.pptx';
      fileInput.style.display = 'none';
      fileInput.addEventListener('change', function () {
        var f = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (!f) return;
        toast('正在导入 ' + f.name + ' …', 30000);
        fetch('/api/import?name=' + encodeURIComponent(f.name), { method: 'POST', body: f })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || j.error || !j.id) throw new Error(j && j.error ? j.error : '导入失败');
            go({ fileType: j.fileType, id: j.id });
          })
          .catch(function (err) { toast('导入失败：' + (err && err.message ? err.message : err), 8000); });
      });
      (document.body || document.documentElement).appendChild(fileInput);
    }
    fileInput.click();
  }

  var recent = [];
  function loadRecent() {
    return fetch('/api/docs').then(function (r) { return r.json(); }).then(function (j) {
      recent = (j && j.docs) || [];
      return recent;
    }).catch(function () { return recent; });
  }
  var KIND_LABEL = { docx: '文档', xlsx: '表格', pptx: '演示' };

  // -------------------------------------------------------- second window
  var openBusy = false;
  function setButtonText(text) {
    var btn = document.getElementById('dopame-open-second');
    if (btn) btn.textContent = text;
  }
  function openSecondWindow() {
    if (openBusy) return;
    openBusy = true;
    setButtonText('正在打开…');
    var cur = docFromSearch();
    var req = { kind: 'open-document', fileType: cur.fileType, id: cur.id, user: peerUser() };
    var liveKey = currentKey();
    if (liveKey) req.key = liveKey;
    function ok() { openBusy = false; setButtonText('再开一个窗口'); }
    function fail(err) {
      openBusy = false;
      setButtonText('再开一个窗口');
      toast('开窗失败：' + (err && err.message ? err.message : String(err)), 8000);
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

  // ------------------------------------------------------- page controls
  // The system menu's onSelect may not count as a user gesture for the file
  // picker, so the same actions are also on buttons in the page.
  var BTN = 'height:28px;padding:0 10px;border:0;border-radius:8px;background:#5b4bdb;color:#fff;font:12px/28px system-ui,sans-serif;cursor:pointer;box-shadow:0 1px 4px rgba(0,0,0,.25);margin-right:6px;';
  function button(id, text, onClick) {
    var b = document.createElement('button');
    b.id = id;
    b.type = 'button';
    b.textContent = text;
    b.style.cssText = BTN;
    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      onClick();
    }, true);
    return b;
  }
  function panelItem(text, onClick) {
    var a = document.createElement('div');
    a.textContent = text;
    a.style.cssText = 'padding:6px 12px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:320px;';
    a.addEventListener('mouseenter', function () { a.style.background = '#efedfb'; });
    a.addEventListener('mouseleave', function () { a.style.background = ''; });
    a.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      hidePanel();
      onClick();
    }, true);
    return a;
  }
  var panel = null;
  function hidePanel() { if (panel) panel.style.display = 'none'; }
  function togglePanel() {
    if (panel && panel.style.display !== 'none') { hidePanel(); return; }
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'dopame-file-panel';
      panel.style.cssText = 'position:fixed;z-index:2147483647;bottom:82px;left:12px;min-width:200px;padding:6px 0;border-radius:10px;background:#fff;color:#1f1d26;font:13px/1.4 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.25);';
      (document.body || document.documentElement).appendChild(panel);
      document.addEventListener('mousedown', function (ev) {
        if (panel && ev.target && !panel.contains(ev.target) && ev.target.id !== 'dopame-file') hidePanel();
      }, true);
    }
    renderPanel();
    panel.style.display = 'block';
    loadRecent().then(renderPanel);
  }
  function renderPanel() {
    if (!panel) return;
    panel.textContent = '';
    panel.appendChild(panelItem('新建文档', function () { newDocument('docx'); }));
    panel.appendChild(panelItem('新建表格', function () { newDocument('xlsx'); }));
    panel.appendChild(panelItem('新建演示文稿', function () { newDocument('pptx'); }));
    panel.appendChild(panelItem('导入本机文件…', importLocal));
    var cur = docFromSearch();
    var others = recent.filter(function (d) { return !(d.id === cur.id && d.fileType === cur.fileType); }).slice(0, 8);
    if (others.length) {
      var h = document.createElement('div');
      h.textContent = '最近文档';
      h.style.cssText = 'padding:6px 12px 2px;font-size:11px;opacity:.6;border-top:1px solid #e4e2ec;margin-top:4px;';
      panel.appendChild(h);
      others.forEach(function (d) {
        panel.appendChild(panelItem((KIND_LABEL[d.fileType] || d.fileType) + ' · ' + d.title, function () { go(d); }));
      });
    }
  }
  function mountButtons() {
    if (document.getElementById('dopame-controls')) return;
    var host = document.body || document.documentElement;
    if (!host) return;
    var bar = document.createElement('div');
    bar.id = 'dopame-controls';
    bar.style.cssText = 'position:fixed;z-index:2147483647;bottom:48px;left:12px;display:flex;';
    bar.appendChild(button('dopame-file', '文件', togglePanel));
    bar.appendChild(button('dopame-open-second', '再开一个窗口', openSecondWindow));
    host.appendChild(bar);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountButtons);
  else mountButtons();

  document.addEventListener('keydown', function (ev) {
    if ((ev.ctrlKey || ev.metaKey) && ev.shiftKey && (ev.key === 'N' || ev.key === 'n')) {
      ev.preventDefault();
      ev.stopPropagation();
      openSecondWindow();
    }
  }, true);

  // ------------------------------------------------- window lifecycle
  // DocService runs in the sandbox of the window that started it and dies
  // with that window. Each window sends a heartbeat; when the window that
  // owns DocService is closed while other windows are open, it saves, hides,
  // and turns into a small "host" page that closes itself after the last
  // editor window is gone. Every closing window saves first.
  var winId = 'w' + Math.random().toString(36).slice(2, 10);
  var beating = true;
  function beat() {
    if (!beating) return;
    fetch('/api/peer?win=' + winId + '&role=editor&key=' + encodeURIComponent(currentKey()), { method: 'POST' }).catch(function () {});
  }
  beat();
  setInterval(beat, 3000);

  // hide() is not kept across the page load below (the host page comes up
  // visible again), so minimize, and the host page minimizes itself too.
  function tuckAway(self) {
    try {
      if (self && typeof self.minimize === 'function') Promise.resolve(self.minimize()).catch(function () {});
      else if (self && typeof self.hide === 'function') self.hide();
    } catch (e) {}
  }
  function becomeHost(self) {
    beating = false;
    tuckAway(self);
    var target = '/host?win=' + encodeURIComponent(winId) + '&key=' + encodeURIComponent(currentKey());
    leaveEditor().then(function () { location.replace(target); });
  }

  function setMenus(self) {
    if (!self || typeof self.setMenus !== 'function') return;
    var items = [
      { id: 'new-docx', label: '新建文档', onSelect: function () { newDocument('docx'); } },
      { id: 'new-xlsx', label: '新建表格', onSelect: function () { newDocument('xlsx'); } },
      { id: 'new-pptx', label: '新建演示文稿', onSelect: function () { newDocument('pptx'); } },
      { type: 'separator' },
      { id: 'import', label: '导入本机文件…', onSelect: importLocal },
      { id: 'save-now', label: '立即保存', onSelect: function () {
        flush(10000).then(function (r) { toast(r && (r.saved || r.error === 4) ? '已保存' : '保存请求已发送', 4000); });
      } }
    ];
    var cur = docFromSearch();
    var others = recent.filter(function (d) { return !(d.id === cur.id && d.fileType === cur.fileType); }).slice(0, 8);
    if (others.length) {
      items.push({ type: 'separator' });
      others.forEach(function (d, i) {
        items.push({ id: 'recent-' + i, label: (KIND_LABEL[d.fileType] || d.fileType) + ' · ' + d.title, onSelect: function () { go(d); } });
      });
    }
    try {
      self.setMenus([
        { id: 'file', label: '文件', items: items },
        // No shortcut field and no window.shortcut(): the official session
        // manager answers 501 for window.shortcut. Ctrl+Shift+N is handled in
        // the page (keydown above).
        { id: 'collab', label: '协同', items: [{ id: 'open-second', label: '在新窗口打开同一文档（Ctrl+Shift+N）', onSelect: openSecondWindow }] }
      ]);
    } catch (e) {}
  }

  import('acde:window').then(function (m) {
    var self = m.window || m.default;
    if (!self) return;
    if (typeof self.on === 'function') {
      self.on('request', function (request) {
        if (request && request.kind === 'open-document') applyDoc(request);
      });
      try {
        // The platform waits at most 3 seconds for an answer, then closes
        // anyway, so answer "keep" at once, save, and then either turn into
        // the host page or close with self.close() (which skips beforeclose).
        var closing = false;
        self.on('beforeclose', function () {
          if (closing) return true; // second click while saving: close now
          closing = true;
          var t0 = Date.now();
          // Answer at once (the page may be busy for a while after typing),
          // then give the editor a moment to send what was just typed.
          setTimeout(function () {
            withTimeout(fetch('/api/peers?win=' + winId).then(function (r) { return r.json(); }), 5000, null).then(function (p) {
              var host = !!(p && p.owned && p.others > 0);
              try {
                fetch('/api/diag', { method: 'POST', headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({ tag: 'beforeclose', win: winId, peers: p, ms: Date.now() - t0, host: host }) }).catch(function () {});
              } catch (e) {}
              if (host) {
                beating = false;
                tuckAway(self);
              } else {
                toast('正在保存…', 12000);
              }
              flush(9000).then(function () {
                if (host) { becomeHost(self); return; }
                try { self.close(); } catch (e) { closing = false; }
              });
            });
          }, 1000);
          return false;
        });
      } catch (e) {}
    }
    setMenus(self);
    loadRecent().then(function () { setMenus(self); });
  }).catch(function () {});
})();
