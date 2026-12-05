const statusEl = document.querySelector('#status')

function setStatus(text) {
  statusEl.textContent = text
}

try {
  const health = await (await fetch('/api/health')).json()
  if (!window.DocsAPI || !window.DocsAPI.DocEditor) {
    setStatus('api.js 未加载：DocsAPI 不存在。dsRoot=' + health.dsRoot)
  } else {
    const key = 'smoke-docx-' + Date.now()
    const origin = location.origin
    window.editor = new window.DocsAPI.DocEditor('editor', {
      width: '100%',
      height: '100%',
      type: 'desktop',
      documentType: 'word',
      document: {
        title: 'Untitled.docx',
        url: origin + '/files/new.docx',
        fileType: 'docx',
        key,
        permissions: { edit: true, download: true, print: true },
      },
      editorConfig: {
        mode: 'edit',
        lang: 'zh-CN',
        callbackUrl: origin + '/callback',
        customization: {
          anonymous: { request: false, label: 'tele' },
          compactHeader: false,
          help: false,
        },
      },
      events: {
        onAppReady() {
          const iframe = document.querySelector('#editor iframe')
          setStatus(
            '编辑器 onAppReady。iframe=' +
              (iframe ? '有' : '无') +
              '；尚未接入 DocService，打开文档仍可能失败。',
          )
        },
        onDocumentReady() {
          setStatus('文档已就绪，可检查显示和输入。')
        },
        onError(event) {
          const err = event && event.data
          setStatus('编辑器报错：' + (typeof err === 'string' ? err : JSON.stringify(err)))
        },
      },
    })
    const iframe = document.querySelector('#editor iframe')
    setStatus(
      '已调用 DocsAPI.DocEditor。iframe=' +
        (iframe ? '已创建 src=' + iframe.src : '尚未出现') +
        '。版本健康检查：' +
        health.version,
    )
  }
} catch (err) {
  setStatus('启动失败：' + (err && err.message ? err.message : String(err)))
}
