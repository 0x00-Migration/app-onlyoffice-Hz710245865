# 为何 DocsAPI 的 iframe 打不开编辑器

日志：`acde-dom: GET /web-apps/apps/documenteditor/main/index.html: no network; refused`

原因（acdev runtime 1.2.3）：
- 只有 `init.kind === "window"` 且应用有 backend 时，才会给页面 `transport.port`。
- iframe 页面的 `transport.port` 为 null。
- `backendTarget()` 在 port 为空时返回 null，于是同源 GET 也被拒绝。
- iframe 只能读打包进应用的静态资源（`host.readAsset`），不能访问应用后端。

因此官方 DocsAPI（父页建 iframe，再 postMessage）在 Dopame 上不能按原样工作。这与清单「迁移前先读」第 8 条「编辑区放在 iframe 里的编辑器用不了，要换掉」一致。

做法：把 documenteditor / spreadsheeteditor / presentationeditor 放在主窗口打开（主窗口有 backend transport），用同页 postMessage 完成原来的 init / openDocument 握手。
