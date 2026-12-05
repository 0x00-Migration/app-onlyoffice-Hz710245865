# 前端精简记录

时间：2026-12-04 02:02:42（Asia/Shanghai）

## 精简前

| 路径 | 字节 | 约等于 |
|---|---:|---:|
| `web-apps` | 557192719 | 575M |
| `sdkjs` | 250961348 | 243M |
| `sdkjs-plugins` | 279058 | 468K |
| `dictionaries` | 229678999 | 220M |
| `fonts` | 702590970 | 674M |
| `core-fonts` | 164299949 | 158M |
| `document-templates` | 4599282 | 5.0M |
| `document-formats` | 24101 | 28K |

- web-apps + dictionaries（清单口径）：786871718 字节
- 含 sdkjs/fonts/core-fonts 等静态树：1909626426 字节

### 帮助文档（将删除）

- `web-apps/apps/documenteditor/main/resources/help` 73M (67651971 字节)
- `web-apps/apps/presentationeditor/main/resources/help` 49M (46456479 字节)
- `web-apps/apps/visioeditor/main/resources/help` 4.0M (3715111 字节)
- `web-apps/apps/common/main/resources/help` 2.9M (2496359 字节)
- `web-apps/apps/pdfeditor/main/resources/help` 16M (15311664 字节)
- `web-apps/apps/spreadsheeteditor/main/resources/help` 272M (261620811 字节)

### 词典：保留 en_US、en_GB 和根目录 README.md，其余删除

## 精简后

| 路径 | 字节 | 约等于 |
|---|---:|---:|
| `web-apps` | 159940324 | 161M |
| `sdkjs` | 250961348 | 243M |
| `sdkjs-plugins` | 279058 | 468K |
| `dictionaries` | 2092528 | 2.1M |
| `fonts` | 702590970 | 674M |
| `core-fonts` | 164299949 | 158M |
| `document-templates` | 4599282 | 5.0M |
| `document-formats` | 24101 | 28K |

- web-apps + dictionaries（清单口径）：162032852 字节
- 含 sdkjs/fonts/core-fonts 等静态树：1284787560 字节

未动 sdkjs、fonts、core-fonts，以免影响已验证的打开/保存和字体显示。若把字体缓存一并算进前端，总体仍远大于 300 MB。

## 更正（2026-12-04 10:03 Asia/Shanghai）

清单原文「前端去掉帮助文档和多余词典后约 300 MB」是说计算前端体积时不计入帮助文档和多余词典，不是要求把这些文件删掉。

已从官方包 `vendor/onlyoffice-documentserver_amd64.deb` 恢复全部帮助目录和词典。恢复后：

- `web-apps` 557192719 字节
- `dictionaries` 229678999 字节（50 项，含各语言词典和 README）
- 帮助文件 18324 个，词典文件 313 个，与官方包逐文件一致

上面「精简后」一节记录的是误删之后的状态，不要再按那个状态删文件。
