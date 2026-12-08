# 本地部署 ONLYOFFICE Docs（Dopame）

工作目录：仓库根目录（本机拷贝后的路径，不必是 `/workspace/...`）。
应用：`app/`（id `onlyoffice-docs`）。
官方包：`vendor/documentserver-v10.0.0/`（Community 10.0.0-169）。

已验证的文档在 `ds-data/docs/`（`work.docx` / `work.xlsx` / `work.pptx`、导入稿 `import-doc.docx` / `import-sheet.xlsx`）。不要为了“清环境”删它们。

## 明天在本机怎么起

不需要、也不应当再手工起 `127.0.0.1:18000` 或 `18081`。`notes/start-docservice.sh` 和 `notes/start-fileserver.py` 只留作排错，正常运行用不到。

```
cd <仓库根目录>
. notes/env.sh
cd app
acdev dev
```

`notes/env.sh` 会按仓库根设置 `ONLYOFFICE_WORK_ROOT` 和 `ONLYOFFICE_DS_ROOT`。本机若不用这份 env，也可以自己导出这两个变量，或把 `app/work-root.txt`、`app/ds-root.txt` 改成本机真实路径。这两个 txt 里若仍是云端的绝对路径且在本机不存在，后端会忽略它们。官方 Dopame OS 的 acdev 0.1.3 可能不会把这两个变量传进后端子进程；后端会从正在运行的文件向上查找 `vendor/documentserver-v10.0.0` 树或 `acde.config.jsonc`（`paths.ts`），应用文件在 `app/` 下或直接在仓库根都能解析。路径解析检查：`bun paths.check.ts`。

应用后端启动时会：

1. 写出带本机路径的 `ds-data/runtime-config/local.json`（不再依赖写死的云端路径）。
2. 在进程内拉起文档网关：优先监听 `ds-data/callback.sock`，处理 DocService 的文档下载（`/doc-store/...`）和保存回调（`/callback`）。
3. 拉起官方 `DocService`（同一用户下的子进程，不是再开一个要人手工管的 TCP 服务）。优先通过 `app/ds-preload.so`（`LD_PRELOAD`）把 DocService 的 `18000` 监听改到 `ds-data/docservice.sock`，并把对 `127.0.0.1:18081` 的下载/回调连接改到 `callback.sock`。编辑器配置里的文档 URL / `callbackUrl` 对 DocService 仍写成 `http://127.0.0.1:18081/...`，由 preload 在进程内改写，应用后端自己的 `listen` 仍是 Dopame 的应用私有 AF_UNIX。
4. 若 unix 监听失败（例如非 Linux、或没有可用的 preload），则自动回退：DocService 听 `127.0.0.1:18000`，回调网关额外听 `127.0.0.1:18081`。这仍由应用拉起，不必手工执行旧脚本。
5. 拉起后等 DocService 真正开始监听，unix 和 TCP 共用同一个超时，默认 180 秒（QEMU TCG + 9p 下冷启动较慢，原先 20 秒不够）。socket 一就绪就继续。可用 `ONLYOFFICE_DOCSERVICE_LISTEN_TIMEOUT_MS` 覆盖。超时解析检查：`bun ds-host.check.ts`。
6. 多个窗口：用 `docservice.start.lock` 串行启动；持锁后先探测已有的 DocService（socket 能接受请求，或 pid 文件里的进程仍是我们的 DocService），健康就复用，不删它的 socket。DocService 以 detached 方式拉起。运行时文件（socket、pid、锁、生成的配置）优先放 `ACDE_APP_DATA` 或 `ONLYOFFICE_RUNTIME_ROOT`，否则放 `ds-data/`。

入口必须是 `/`（例如 `/?fileType=xlsx&id=work`）。不要把整页导航到非 `/` 的路径，否则会打到 Dopame 的 `80.sock`。

`/api/health` 会返回 `docService.mode`（`unix` 或 `tcp`），以及 backendPid、是否复用 / 拥有 DocService、socket inode、pid 文件、最近的编辑会话和 key，用来对照两个窗口是不是同一个 DocService、同一个文档 key。日志在 `ds-logs/docservice.out`、`ds-logs/ds-preload.log`。

## 前端体积

清单「前端去掉帮助文档和多余词典后约 300 MB」是体积口径：算前端大小时不计入帮助文档和多余词典，不是要把这些文件删掉。

曾误删帮助和多余词典，已从官方包恢复。当前帮助目录和词典与官方包一致。记录见 `notes/frontend-slim.md`。

## 当前限制（本机验证时注意）

- 编辑器必须在主窗口运行，不能放进 iframe（iframe 到不了应用后端）。
- 浏览器到 DocService 的 WebSocket 升级仍会收到 `426`，通道走 Socket.IO HTTP polling（`pingInterval` 4s）。若本机桌面会话里升级仍然失败，继续用 polling 即可，不需要改回手工 TCP 服务。
- 核心功能 5（双窗口协同）在独立的 `acdev dev` 会话里会得到 `apps.open is not supported in this session`，这轮不再重试。`acde.config.jsonc` 已保留 `"multiple": true` 和 `"capabilities": { "open": ["onlyoffice-docs"] }`，请在本机桌面会话里验证。
- 本次推送是为了在认领后 48 小时内完成首次推送，避免自动收回。本地验证仍未做完；完整验收以主办方干净的 Dopame OS 为准。

## 若 DocService 没起来

先看 `ds-logs/docservice.out` 和 `ds-logs/ds-preload.log`，以及 `/api/health` 的 `docService` 字段。Linux x86_64 已带预编译的 `app/ds-preload.so`；若本机架构不同且装了 `gcc`，后端会尝试按 `ds-preload.c` 现编一份到 `ds-data/`。排错时不要先手工起旧的 18000/18081 脚本，以免和自动拉起的进程抢端口。
