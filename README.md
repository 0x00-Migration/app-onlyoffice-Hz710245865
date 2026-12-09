# ONLYOFFICE Docs for Dopame OS

## 原项目
- 地址：https://github.com/ONLYOFFICE/DocumentServer
- 版本：v10.0.0（Community 10.0.0-169，2026-10-12）
- 许可证：AGPL-3.0（见 `LICENSE`）

## 改了什么
- 编辑器放在应用主窗口运行，不放进 iframe。Dopame 里 iframe 拿不到应用后端。
- 用 DocService 单进程模式，由应用后端拉起官方 DocService。
- 打开时下载文档、保存时回调外壳，改为 DocService 进程内处理：`ds-hook.cjs` 经 `NODE_OPTIONS --require` 预加载进 DocService，直接读文档、直接把保存结果写回文档目录；DocService 监听改到数据目录下的 AF_UNIX 套接字。保存只有这一个写入方；它写不了时才把回调放进 `callback-inbox/`，由某个窗口的后端认领后补写。
- 保存时只接受与文档同类型的输出（`.docx` 只收 `output.docx`）。「下载为 PDF」的输出目录和保存目录同形（`<key>_<n>/output.pdf`），以前会被当成新版本盖到 `.docx` 上。
- 打开 autoAssembly 定时保存；编辑器配置打开 `forcesave`，Ctrl+S / 保存按钮立即落盘。
- 每个窗口是独立的沙箱（自己的 PID 和网络命名空间），关掉窗口会结束其中所有进程，包括它拉起的 DocService。对应做法：
  - 多个窗口共用一个 DocService，靠数据目录下的套接字找到它；判断它是否活着只看套接字，不看 pid（别的窗口的 pid 在这里没有意义）。
  - 启动锁是带租约的目录锁（`docservice.start.lock.d`），持有者每 5 秒续租，20 秒不续租视为残留；`keys.json.lock` 超过 3 秒视为残留。被杀掉的窗口不会再卡住后面的启动和保存。
  - 每个窗口每 3 秒写一次心跳（`peers/`）。关闭窗口前先保存（forcesave 并等待文件落盘）；关的是拉起 DocService 的窗口、而别的窗口还开着时，它改为隐藏，换成一个「保持文档服务」的小页面，等其余窗口都关掉后再保存并自行关闭。
  - 其他窗口发现 DocService 连不上时，在自己的沙箱里重新拉起一个（兜底；这时未保存的协同内容以最后一次落盘为准）。
- 新建、导入、最近文档：左下角「文件」按钮和系统菜单「文件」里有 新建文档 / 新建表格 / 新建演示文稿 / 导入本机文件 / 最近文档。导入的文件存成新 id（`imp-…`），原文件名作为标题保留，不会覆盖已有文档。不带参数打开应用时，打开上次打开的文档。
- 下载：「文件 → 下载为」导出的文件经 `acde:fs` 保存到本机（有保存对话框就用对话框，否则存到「下载」目录，重名自动加序号）；平台不提供时退回浏览器下载并提示。
- 插入本机图片：图片上传路由 `/upload/` 转给 DocService（以前落到 404，编辑器提示 “Image URL is incorrect”）。
- 网页兼容：这个 webview 里 `element.attributes['名字']` 取不到值，导致提示框 OK / 回车报错、编辑器变灰，以及「下载为」点格式没有反应。启动时检测，必要时补上；提示框按钮和「下载为」另有针对性修补。`MouseEvent.which` 缺失时同样补上。检测结果和前 60 次鼠标事件以 `[oo-diag]` 写进日志（`ds-logs/diag.log`），便于在验收机上确认。
- 发给 DocService 的 Host 固定为 `acde.local`（页面发给后端的请求 Host 是不带端口的 `localhost`，DocService 会据此生成浏览器打不开的地址）；DocService 自己访问 `acde.local` 时由 `ds-hook.cjs` 转回它自己（沙箱里解析不了 `acde.local`）。
- DocService 子进程去掉代理环境变量（沙箱里的代理拒绝回环地址），限制线程数（`--v8-pool-size=2`、`UV_THREADPOOL_SIZE=2`，每个应用最多 256 个任务）。
- 第二个窗口与第一个窗口是同一个 Dopame 用户（tele），编辑器里用不同的编辑者 id，名字显示为「tele（另一个窗口）」。
- DocService 起不来时，页面顶部显示原因和日志位置，不再一直停在加载中。
- 路径解析集中到 `paths.ts`：从正在运行的后端文件向上找 `vendor/documentserver-v10.0.0` 或 `acde.config.jsonc`；txt 里写的路径不存在时忽略。
- 等待 DocService 开始监听的超时默认 180 秒（虚拟机里冷启动较慢），进程退出则立即放弃；启动失败后 30 秒内不重复拉起。可用 `ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS` 覆盖。
- 页面脚本在 `dopame-boot.js`（最先执行：兼容修补、下载、诊断、启动）和 `dopame-ui.js`（菜单、按钮、导入、开第二个窗口、关窗保存），由 `server.ts` 注入编辑器页面。
- x2t 等原生程序随官方 Linux 包带上，不在仓库里（超过 GitHub 单文件限制）。构建或运行前先执行 `scripts/fetch-documentserver.sh`。
- 清单里「前端去掉帮助文档和多余词典后约 300 MB」是体积口径，不是把这些文件删掉。

## 服务
- 随包带的：ONLYOFFICE Docs Community 10.0.0-169 的 DocService / FileConverter（含 x2t）。应用后端与 DocService 之间用应用数据目录（`ACDE_APP_DATA`）下的 AF_UNIX 套接字 `docservice.sock` 通信；套接字不可用时回退 `127.0.0.1:18000`（只在同一窗口的沙箱内）。
- 现场安装的：无。不需要 RabbitMQ 或外部数据库（9.4.0 起社区版已合成一个 Node 进程）。

## 核心功能怎么验
1. 新建一个文档，输入文字、设标题和加粗、插入本机图片和一个 3×3 表格，保存后关掉应用再打开，内容和格式都在。（「文件 → 新建文档」；插图用「插入 → 图片 → 来自文件」）
2. 新建一个表格，填几个数字并用 =SUM() 和 =AVERAGE() 算出正确结果，保存后重开公式和结果都在。（「文件 → 新建表格」）
3. 新建一个演示文稿，加三页幻灯片（标题、文字、图片），保存后重开页数和内容不变，能从头放映。（「文件 → 新建演示文稿」）
4. 从本机导入一个 docx 和一个 xlsx，打开后内容正确可编辑；改动后分别下载为 docx/xlsx 和 PDF，到本机用别的软件打开内容一致。（「文件 → 导入本机文件」；编辑器「文件 → 下载为」）
5. 开两个窗口打开同一个文档，一个窗口输入的文字几秒内出现在另一个窗口，并显示另一位编辑者。（菜单「协同 → 在新窗口打开同一文档」或左下角「再开一个窗口」）

当前进度（观察记录，不是验收结论）：
- 2026-12-09 在官方 Dopame OS（KVM）上测的是本 README 所述改动之前的版本：第 1 条除插入本机图片外通过；第 5 条两个窗口能同步输入、显示对方，但关掉第一个窗口后第二个窗口断线；第 2、3、4 条因为没有新建 / 导入入口走不通。
- 本 README 所述的改动在开发机上通过了单元检查和页面脚本检查（`save-path.check.ts` 等），**还没有在官方 Dopame OS 上重新测过**。
- 已知未确认：`beforeclose` 能否取消关窗、`hide()` 是否可用、`acde:fs` 保存对话框是否可用，取决于平台；不可用时分别退回为「窗口照常关闭、其他窗口重新拉起 DocService」「最小化」「存到下载目录 / 浏览器下载」。

## 新功能
- 暂无（「文件」菜单的新建 / 导入 / 最近文档是为了让核心功能在 Dopame 上可用而加的入口）。

## 总管
- 总管能操作：尚未专门加语义。
- 总管能调用：尚未声明功能。

## AI 工具
- 使用了 Grok Bot（猎星2）协助迁移与推送。
- 使用了 Codex 审查多窗口保存与轮询代理（961896d 的 A–D 修改）。
- 使用了 Claude 审查并修改窗口生命周期、保存路径、入口和网页兼容（本 README 所述 2026-12-09 的改动）。

## 怎么运行
```
./scripts/fetch-documentserver.sh
bun install
acdev dev
```
入口必须是 `/`（例如 `/?fileType=docx&id=work`）。说明见 `notes/RUN.md`。

检查（不需要 DocService）：
```
bun ds-host.check.ts
bun keys-store.check.ts
bun proxy-doc.check.ts
bun save-path.check.ts
```
