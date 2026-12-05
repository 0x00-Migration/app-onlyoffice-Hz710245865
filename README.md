# ONLYOFFICE Docs for Dopame OS

## 原项目
- 地址：https://github.com/ONLYOFFICE/DocumentServer
- 版本：v10.0.0（Community 10.0.0-169，2026-10-12）
- 许可证：AGPL-3.0（见 `LICENSE`）

## 改了什么
- 编辑器放在应用主窗口运行，不放进 iframe。Dopame 里 iframe 拿不到应用后端。
- 用 DocService 单进程模式，由应用后端在进程内拉起官方 DocService。
- 打开时下载文档、保存时回调外壳，改为 unix 套接字上的进程内调用（`ds-preload.so` 把监听和回调改到套接字）。非 Linux 或 preload 不可用时回退到本机回环端口，仍由应用拉起。
- 打开 autoAssembly 定时保存。
- x2t 等原生程序随官方 Linux 包带上，不在仓库里（超过 GitHub 单文件限制）。构建或运行前先执行 `scripts/fetch-documentserver.sh`。
- 清单里「前端去掉帮助文档和多余词典后约 300 MB」是体积口径，不是把这些文件删掉。

## 服务
- 随包带的：ONLYOFFICE Docs Community 10.0.0-169 的 DocService / FileConverter（含 x2t）。通信优先用仓库内 `ds-data/` 下的 AF_UNIX 套接字（`docservice.sock`、`callback.sock`），失败时回退 `127.0.0.1:18000` / `127.0.0.1:18081`。
- 现场安装的：无。不需要 RabbitMQ 或外部数据库（9.4.0 起社区版已合成一个 Node 进程）。

## 核心功能怎么验
1. 新建一个文档，输入文字、设标题和加粗、插入本机图片和一个 3×3 表格，保存后关掉应用再打开，内容和格式都在。
2. 新建一个表格，填几个数字并用 =SUM() 和 =AVERAGE() 算出正确结果，保存后重开公式和结果都在。
3. 新建一个演示文稿，加三页幻灯片（标题、文字、图片），保存后重开页数和内容不变，能从头放映。
4. 从本机导入一个 docx 和一个 xlsx，打开后内容正确可编辑；改动后分别下载为 docx/xlsx 和 PDF，到本机用别的软件打开内容一致。
5. 开两个窗口打开同一个文档，一个窗口输入的文字几秒内出现在另一个窗口，并显示另一位编辑者。

当前进度：在开发云端环境中，第 1 到第 4 条已跑通；第 5 条在独立 `acdev dev` 会话里因 `apps.open is not supported in this session` 未通过。本地验证尚未做完。验收以主办方干净的 Dopame OS 为准。

## 新功能
- 暂无。

## 总管
- 总管能操作：尚未专门加语义。
- 总管能调用：尚未声明功能。

## AI 工具
- 使用了 Grok Bot（猎星2）协助迁移与推送。

## 怎么运行
```
./scripts/fetch-documentserver.sh
bun install
acdev dev
```
入口必须是 `/`（例如 `/?fileType=docx&id=work`）。说明见 `notes/RUN.md`。
