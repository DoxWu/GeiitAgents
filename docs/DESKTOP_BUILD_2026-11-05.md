# Windows 桌面开发版 dev.82 构建记录

日期：2026-11-05。按用户要求重新打包当前开发分支，没有安装或部署。

## 版本与范围

- 版本：`0.1.0-dev.82`；产品：`GeiIt Agents Dev`；架构：Windows x64；安装器：NSIS。
- 代码基线：`develop/geiit-agents` 的 `eccf0af`，仅递增开发版 Tauri 版本；正式版配置未修改。
- 包含此前完成的文档新建/历史入口分离、图片转可编辑图表、生图最终提示词编辑，以及 SVG/GIF 格式与动画模板。此前各模块的测试记录仍为对应工作批次的历史结果。
- 本次命令：在 `kb_qa_system/frontend` 运行 `npm run desktop:build`，退出码0；包含 TypeScript、桌面模式 Vite 构建、Rust release 编译与 NSIS 打包。

## 产物

以下路径均相对项目根目录：

| 产物 | 路径 | 字节数 | SHA-256 |
| --- | --- | ---: | --- |
| Windows安装包 | `kb_qa_system/frontend/src-tauri/target-dev/release/bundle/nsis/GeiIt Agents Dev_0.1.0-dev.82_x64-setup.exe` | 14,268,974 | `9e8f48c6ce8df476013d2afaae458a503052545a5c38b713c490acdab9390f77` |
| 桌面程序 | `kb_qa_system/frontend/src-tauri/target-dev/release/geiit-workbench.exe` | 17,131,008 | `3b17dad0c8bbca51936996f5f708931c96519241de395e6cf17f521b2b96d1a2` |

两项的 Windows 文件/产品版本均为 `0.1.0-dev.82`，Authenticode 状态均为 `NotSigned`。安装包生成于2026-11-05 05:19:23 UTC，程序生成于05:19:25 UTC。校验清单同时保存于安装包目录的 `SHA256SUMS-dev82.txt`。

## 本次验证

- 使用新EXE运行 `node scripts/verify-native-image.mjs --output ../../.tools/desktop-build-20261105/native`；新建隔离 WebView2 profile，不访问用户原密钥库。
- 最终24项检查全部通过，15次合成HTTP请求，页面异常0；没有传入真实供应商环境参数，真实模型请求0。
- 覆盖启动与原生命令权限、URL下载不泄露Key、参考原图multipart发送、错误分类、实际按钮生图与原文件下载、任务隔离/复制/删除/取消、加密锁库和页面重载、深浅主题390/768/1280/1600px布局及预览权限隔离。
- 原生接收有效1600×1024 PNG共4,917,792字节；工作室展示/下载的PNG共3,147,780字节，下载字节与合成原图一致。没有在本轮重新执行4K、大容量、真实供应商SVG/GIF或全部单元测试；这些不属于本次打包验收结论。
- 已查看最终桌面截图；验收宿主及其WebView2子进程退出，按隔离profile路径复核残留进程数0。
- 自动审批以策略限制拒绝删除本次隔离WebView2缓存；`.tools/desktop-build-20261105/native/run-tTkEPR/webview` 暂留，没有更换方式绕过删除限制。此限制不影响安装包与验收结果。
- 本次日志、截图及JSON报告保存在忽略目录 `.tools/desktop-build-20261105/`；最终原生报告为 `native/run-tTkEPR/result.json`，构建产物元数据为 `artifacts.json`。

## 边界与同步

- 本次没有读取/修改项目 `.env`、连接业务数据库、发送邮件或启动Docker。没有安装器安装验收、签名、发布或线上部署；前端保留既有动态/静态重复导入的非阻断构建提示。
- 本轮fetch GitHub因443连接超时失败，未获得最新远端状态，因此不推送；构建版本与记录限定保存为开发分支本地提交，待网络恢复后先fetch核对再普通推送。旧main未改动。
- 既有目标实例迁移、原生复杂Office排版、生产并发/低资源真机及签名开放项未被本次覆盖。
