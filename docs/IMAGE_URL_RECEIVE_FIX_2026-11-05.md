# 生图结果图片 URL 接收修复

日期：2026-11-05。修复模型已返回图片地址但工作台提示“无法安全下载”的问题。

## 原因与行为

部分生图服务返回短时 OSS 图片 URL，地址可能是 HTTP，也可能先响应重定向后到达最终 CDN。原生桌面下载器只接受公网 HTTPS 且禁止所有重定向；服务端下载器同样不跟随重定向。应用因此会在下载前拒绝模型返回的有效图片地址。

公网 HTTP 结果地址现在先升级到 HTTPS，再执行公网地址、端口及 DNS 解析校验。本机模型只可使用与配置端点同源的 loopback HTTP。桌面Rust和服务端下载器手动跟随最多5次重定向，并对每个目标重新执行安全校验；下载器不发送模型 API Key 到图片 CDN，继续限制单图64 MiB、验证实际文件格式，并限制总下载时间60秒。浏览器直连保持禁止自动重定向，因为浏览器不能在请求前逐跳检查跨域重定向目标。

## 验证

- 前端 `workbenchModel` 和图片引用定向测试：43项通过；TypeScript、相关ESLint通过。
- Rust `local_images` 定向测试：15项通过；`rustfmt --check`通过。
- 后端 provider 图片下载测试：6项通过，覆盖公网HTTP升级、跨主机重定向、私网目标拒绝、大小和超时边界。
- 最终 Windows dev.83 EXE 的隔离 WebView2 图片验收：24项通过，15次合成HTTP请求，页面异常0；原生接收及下载图片字节匹配。没有真实供应商请求。
- 本地 `simEnv` 含项目运行依赖，但不含 pytest、pytest-asyncio、ruff。测试使用 simEnv 的运行库并复用系统 pytest 启动器，未安装或更改环境。系统 Anaconda Python 缺少项目后端运行依赖。

## 构建产物

均相对仓库根目录，版本 `0.1.0-dev.83`，Windows x64，未签名：

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `kb_qa_system/frontend/src-tauri/target-dev/release/geiit-workbench.exe` | 17,133,568 | `16abf7e4def0cf2740f0ad5530275135e0b2ae4a8c30ee41a38054a19f3f0085` |
| `kb_qa_system/frontend/src-tauri/target-dev/release/bundle/nsis/GeiIt Agents Dev_0.1.0-dev.83_x64-setup.exe` | 14,270,177 | `1749d14bd5427309018e083c6b35e553e8b5cbe744e3a872308dbd5df24ed99b` |

完整合成原生验收 JSON 与截图位于忽略目录 `.tools/image-url-fix-20261105/native-final/`。开发版尚未安装、发布或部署；未读取/更改`.env`、未连接业务数据库、未发送邮件、未启动Docker。浏览器直连可能受供应商CORS限制，且仍拒绝自动重定向；本次重点验收桌面原生及服务端安全下载。
