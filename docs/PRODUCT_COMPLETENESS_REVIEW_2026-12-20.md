# GeiIt Agents · 功能完整性审查与改造清单

2026-12-20（工作区当地日期）｜分支 `develop/geiit-agents`｜代码基线 `10261a9`｜[工作记录](WORK_LOG.md)

> **实施更新（2026-12-20）**：[改造实施与验收记录](PRODUCT_COMPLETENESS_IMPLEMENTATION_2026-12-20.md) 对照 01–30 列出代码提交、验证、两项迁移与未完成范围。以下保留实施前的审查证据和原验收标准。

**建议先把“开始任务 → 得到可用成果 → 下次能接着做”打通。** 本地复现表明，光调大模型、文件或并发上限，仍会遇到切页丢稿、跨对话保留授权、纸面完成但文件不可用等问题。

| 顺序 | 清单 | 本批完成的判断 |
| --- | --- | --- |
| P0，5 项 | 01–05 | 附件与权限不跨边界；组织资产有交接；取图重试不引发第二次生成。 |
| P1，10 项 | 06–15 | 草稿可重开、生图任务可切换、大图可复用、文件交付前能检查。 |
| P1，7 项 | 16–22 | 批量可排队；事件能传结果；不同组织能找到、使用正确资源。 |
| P1，3 项 | 23–25 | 工具返回值、工作簿和图文排版可编辑、可传递。 |
| P2，5 项 | 26–30 | 根据实测扩容，补齐诊断、批处理和恢复指引。 |

**第一批可直接开工的顺序：** 先处理 01–05。随后并行推进“草稿和请求归属”（06、07、12）与“交付前验证”（08–11）。若只能先验收一条办公路径，选“插图 → 生成 PPT 文字 → 导出 → 重开编辑”，它可同时检验图片预算、模型输出协议、任务状态和历史保存。

- 复现编号 T1–T7 见下表。每个编号代表一个操作场景，可能揭示多个问题。30 项是建议的改造单元，并非 30 个已复现缺陷。
- “源码”指当前实现或可见限制；“代码风险”需隔离验证，未认定发生真实泄露、数据损失或重复扣费。下文方框保留审查时的待办快照，实际进度以实施记录为准。

## 本轮如何验证

阅读工作台、云端文档/问答、模型转发、组织与资源仓库、队列、Tauri 原生桥和存储实现。另用 Playwright 在临时 Chromium 上下文加载项目现有前端 dist，路由拦截全部请求，使用合成文件、虚构连接和模拟答复。下载仅检查文件内容；已关闭浏览器。没有用真实用户数据或调用收费模型。

| 编号 | 复现步骤 | 本轮观察 |
| --- | --- | --- |
| T1 | 建两个对话，在较旧对话选 PNG，勾选发送授权，锁定再解锁。 | 选中项变成较新的对话；附件仍在、勾选仍在、发送可点。未点击发送。选图还触发 Cannot set properties of null (setting 'value')。 |
| T2 | 填文档标题和要求、网页名称，先切任务子页，再切顶栏“模型 → 任务”。 | 子页切回时标题保留；顶栏切回后标题和要求为空，网页恢复“新网页”。 |
| T3 | 暂缓模拟生图响应，显示正在生成时新建图片任务，再释放响应，切回原任务。 | 模拟请求已发出；浏览器报告 ERR_ABORTED，旧任务无下载按钮、无失败提示。只证明客户端中止，不代表供应商也会取消。 |
| T4 | 在 PPT 图文页模拟返回 1024×1024、3,147,780 字节的 PNG，插图后生成页面文字。 | 两处预览可读；提交时提示“图片附件无效或超限”，未发文字模型请求。 |
| T5 | 同一 PPT 移除图片后生成文字，检查实际消息，模拟回复 Markdown 标题及正文。 | 系统要求 Markdown，用户消息要求 JSON。历史“已完成 · PPTX”，编辑器报 Unexpected token，未完成填充。 |
| T6 | 选 XLSX，模拟模型以 stop 结束、仅返回一段文字，再点“导出所选格式”。 | 历史显示“已完成 · XLSX”，预览是 .md；导出时才提示没有可导出的表格。 |
| T7 | 网页设计先勾授权后加样图，模拟生成含单个图片占位的 HTML，分别从网页与文档入口导出，再复用设计。 | 加图后授权仍勾选；设计页下载含内嵌 PNG，文档历史下载同一成果却为 src=""。复用后仍是结果预览，未恢复拖拽画布。 |

**边界：** 本轮未重新构建前端或运行 Windows 安装包；未连接真实数据库、Redis、模型、邮件或部署环境，未做压测、破坏性操作、全量回归及 Office 真机渲染。组织、队列、服务端主备等结论来自源码；配置数值指代码默认值，不代表某一部署的实值。

## P0 · 优先处理：授权、共享资产和已付费请求

- [ ] **01　锁库后，待发附件和授权可能进入另一条对话**（实测 T1）

  两个对话中，在旧对话选图、勾选云端授权，锁定再解锁。当前项变成列表首条，原图仍显示，授权仍勾选，发送可用。选图后还出现一次异步清空控件的空指针异常。未点击发送。

  **改造：** 锁库时清空待发图片和授权；草稿按会话隔离。授权绑定账号、接收方、会话和附件版本；选择文件时先保存控件引用，异步回写校验所属会话。

  **验收：** 锁库、换模型、删除会话、慢读文件后切换对话，旧授权均失效；同一文件可再次选择，页面无异常。

  **定位：** [WorkbenchPage.tsx:65](../kb_qa_system/frontend/src/pages/WorkbenchPage.tsx#L65) · [WorkbenchPage.tsx:184](../kb_qa_system/frontend/src/pages/WorkbenchPage.tsx#L184) · [workbenchStore.ts:961](../kb_qa_system/frontend/src/store/workbenchStore.ts#L961)

- [ ] **02　文档追问需逐轮确认来源仍可访问**（代码风险）

  库内选文档时校验权限，并把用户与来源信息存入临时会话。追问处理器读取缓存后直接使用正文，未见同等的会话归属、来源有效性和当前成员资格复核。不能据此推断已经发生泄露。

  **改造：** 在构建模型消息前统一复核会话所有者、来源状态与访问范围；失效时停用对应缓存，保留可解释的重新选择入口。独立上传的临时会话也校验归属。

  **验收：** 在隔离测试库覆盖本人正常追问、切换账号、退组、文档删除和改为私有；失效场景不读取正文用于作答、不发模型请求。

  **定位：** [document_chat.py:351](../kb_qa_system/backend/app/api/routes/document_chat.py#L351) · [document_chat.py:433](../kb_qa_system/backend/app/api/routes/document_chat.py#L433) · [document_chat.py:527](../kb_qa_system/backend/app/api/routes/document_chat.py#L527) · [permission.py:189](../kb_qa_system/backend/app/services/permission.py#L189)

- [ ] **03　组织文档被标成带锁的“个人”**（源码）

  列表和详情只判断是否公共，共享给组织的文件走“个人文档库”分支；选择器也只特殊标识公共。普通查看者还能看到移动和删除按钮，服务端另做管理权限判断。

  **改造：** 公共、个人、组织三类统一呈现，组织显示名称；上传、批量移动和详情同时显示可见对象。服务端返回可执行动作，客户端据此展示。

  **验收：** 普通成员、上传人、子管理员查看同一文件，归属一致、动作各自正确；组织文件在任何入口都不会标成个人。

  **定位：** [DocumentItem.tsx:186](../kb_qa_system/frontend/src/components/documents/DocumentItem.tsx#L186) · [DocumentItem.tsx:272](../kb_qa_system/frontend/src/components/documents/DocumentItem.tsx#L272) · [DocumentPreview.tsx:377](../kb_qa_system/frontend/src/components/documents/DocumentPreview.tsx#L377) · [permission.py:250](../kb_qa_system/backend/app/services/permission.py#L250)

- [ ] **04　注销账号与组织交接缺少联动**（代码风险）

  退组和移除成员有最后一名子管理员保护；注销路径对名下所有文档安排清理并删除账号。组织成员、工作流、共享智能体及能力与用户存在级联关系，可能失去唯一子管理员和他人依赖的成果。

  **改造：** 注销前列出影响和依赖，统一管理员交接规则。明确区分个人内容删除、组织资产移交和停止共享；移交须有明确授权，不默认留存个人数据。

  **验收：** 在临时库验证唯一子管理员、已有接任者、发布者离职和并发变更；未确认的共享资产不被无提示清除，失败能回滚。

  **定位：** [organizations.py:90](../kb_qa_system/backend/app/api/routes/organizations.py#L90) · [auth.py:750](../kb_qa_system/backend/app/api/routes/auth.py#L750) · [user.py:103](../kb_qa_system/backend/app/models/user.py#L103) · [organization.py:83](../kb_qa_system/backend/app/models/organization.py#L83) · [shared_agent.py:16](../kb_qa_system/backend/app/models/shared_agent.py#L16) · [capability.py:11](../kb_qa_system/backend/app/models/capability.py#L11)

- [ ] **05　服务端可能把取图失败变成第二次生成**（代码风险）

  配置多个生图端点时，服务端从所选项遍历后续端点。即使首个端点已成功返回地址，下载或解码失败仍可继续生成；前端仅取图片，未呈现实际使用的模型。存在重复费用和发送范围不清的风险。此项针对服务端，不能据此判断本机直连的历史故障。

  **改造：** 区分未受理、已受理、生成成功、下载失败。已受理或结果不明时禁止静默再生成；保留短期安全取回凭据，重试只取图。请求前展示可用备用范围，变更接收方需用户授权。

  **验收：** 模拟主端点成功、下载首次失败后恢复；生成 POST 恰好一次、只补下载。取消、超时、地址过期均有可选下一步，任务可见实际模型。

  **定位：** [server_image_generation.py:109](../kb_qa_system/backend/app/services/server_image_generation.py#L109) · [server_image_generation.py:159](../kb_qa_system/backend/app/services/server_image_generation.py#L159) · [serverImages.ts:17](../kb_qa_system/frontend/src/api/serverImages.ts#L17) · [ImageGenerator.tsx:54](../kb_qa_system/frontend/src/components/workbench/ImageGenerator.tsx#L54)

## P1 · 第一批：让已开始的任务可恢复、能交付

- [ ] **06　切换页面丢草稿，顶栏与子页行为不同**（实测 T2）

  文档与网页在任务子页间切换能保留；点顶栏“模型”再回来，标题、要求、网页名称回到初始值。PPT 另有一个全局草稿槽，不能表达多份独立的未提交工程。

  **改造：** 用稳定的工程 ID 保存未提交草稿、所属工具和最后编辑位置，防抖落盘；切页前提交最新修改，锁定时清除明文。对话、网页、图表、PPT 独立维护。

  **验收：** 各建两份草稿，依次换页、重启、解锁，内容分别可恢复，授权全部重置；新建不会覆盖旧草稿。

  **定位：** [WorkbenchPage.tsx:149](../kb_qa_system/frontend/src/pages/WorkbenchPage.tsx#L149) · [OfficeTasks.tsx:21](../kb_qa_system/frontend/src/components/workbench/OfficeTasks.tsx#L21) · [DocumentTasks.tsx:23](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L23) · [WebDesigner.tsx:62](../kb_qa_system/frontend/src/components/workbench/WebDesigner.tsx#L62) · [workbenchStore.ts:1078](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1078)

- [ ] **07　切换图片任务会中止正在生成的图片**（实测 T3）

  生图请求属于组件。延迟返回期间“新建图片任务”仍可点，切换后请求中止，切回原任务无结果、无失败提示。当前草稿只存一张 result，重生成也没有版本列表。

  **改造：** 由任务管理器持有请求，按任务 ID 和版本回填；界面仅订阅。新建与编辑不取消旧任务，显式取消、锁库和账号变化分别处理。保留结果版本、实际提示词与可下载副本。

  **验收：** A 运行时创建 B、切换页面、编辑 B，A 结果只回 A；重复生成可找回上一版。锁库按安全策略停止或挂起，解锁后明确显示状态。

  **定位：** [ImageGenerator.tsx:22](../kb_qa_system/frontend/src/components/workbench/ImageGenerator.tsx#L22) · [ImageGenerator.tsx:29](../kb_qa_system/frontend/src/components/workbench/ImageGenerator.tsx#L29) · [ImageStudio.tsx:63](../kb_qa_system/frontend/src/components/workbench/ImageStudio.tsx#L63) · [ImageStudio.tsx:153](../kb_qa_system/frontend/src/components/workbench/ImageStudio.tsx#L153) · [composition.ts:12](../kb_qa_system/frontend/src/officeTasks/composition.ts#L12)

- [ ] **08　能接收的图片不能继续用于 PPT、网页和识图**（实测 T4 + 源码）

  生成结果支持 64 MiB；普通输入只接受每张 1,500,000 字节。PPT 设计允许总图量 128 MiB，手动插图另限 4 MiB；生成页面文字时先校验所有原图和 4 MiB 总量，之后才选前 3 张。网页、图表、聊天与生图参考也复用小图入口。

  **改造：** 把导出原图、预览、发给视觉模型的副本分开；按端点体积与像素预算在本机缩放，展示实际发送页和分辨率。未发送原图不占请求预算，提供仅文字选项及图库直接复用。

  **验收：** 3 MiB 合成 PNG 能完成插图→写文→导出，导出原图不降质；第 4 页大图不阻断前 3 页；需缩图时先展示，仍超限能换图或分批。

  **定位：** [workbenchCapacity.ts:3](../kb_qa_system/frontend/src/services/workbenchCapacity.ts#L3) · [workbenchImages.ts:7](../kb_qa_system/frontend/src/services/workbenchImages.ts#L7) · [PptxDesigner.tsx:149](../kb_qa_system/frontend/src/components/workbench/PptxDesigner.tsx#L149) · [PptxDesigner.tsx:166](../kb_qa_system/frontend/src/components/workbench/PptxDesigner.tsx#L166) · [document.ts:41](../kb_qa_system/frontend/src/officeTasks/document.ts#L41) · [document.ts:62](../kb_qa_system/frontend/src/officeTasks/document.ts#L62) · [WebDesigner.tsx:174](../kb_qa_system/frontend/src/components/workbench/WebDesigner.tsx#L174)

- [ ] **09　PPT 逐页写文指令与解析格式冲突**（实测 T5）

  设计器要严格 JSON，但复用默认 Markdown 文档请求；返回 Markdown 后 JSON.parse 报错，历史仍写“已完成 · PPTX”。直接把类型改成 pptx 也不够，现有 pptx 分支要求按 ## 分页。

  **改造：** 独立定义逐页内容协议，用稳定页/区域 ID、字段约束及错误映射。按页分批，展示缺页和差异，允许用户确认后只补失败区域，保护手写内容。

  **验收：** 正常 JSON、包裹代码块、漏页、错键和 Markdown 都得到可解释结果；有错误时不显示整份成功，已确认页不重做。

  **定位：** [PptxDesigner.tsx:166](../kb_qa_system/frontend/src/components/workbench/PptxDesigner.tsx#L166) · [document.ts:53](../kb_qa_system/frontend/src/officeTasks/document.ts#L53) · [document.ts:57](../kb_qa_system/frontend/src/officeTasks/document.ts#L57) · [pptxContent.ts:14](../kb_qa_system/frontend/src/officeTasks/pptxContent.ts#L14)

- [ ] **10　“模型答完”被当作“文件可交付”**（实测 T5、T6）

  收到非空文字即写入 .md 成果并标成功。选择 XLSX 后，即使没有表格，也要到“导出所选格式”才报错；未完整输出也可进入成功状态。导出时各类按钮混在同一区域。

  **改造：** 把模型草稿、结构校验、渲染、可下载、已保存分成可见状态。先在本机试生成目标格式并检查文件结构，失败保留原文，支持手动修复和局部重试。主操作按格式显示。

  **验收：** 纯文本、坏表格、截断与本机保存失败均不能显示文件就绪；有效文件可直接下载，改一格后本地重新导出无需再调用模型。

  **定位：** [workbenchStore.ts:1365](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1365) · [workbenchStore.ts:1371](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1371) · [DocumentArtifact.tsx:85](../kb_qa_system/frontend/src/components/workbench/DocumentArtifact.tsx#L85) · [xlsx.ts:287](../kb_qa_system/frontend/src/officeTasks/xlsx.ts#L287)

- [ ] **11　网页在历史中导出会丢图，复用后无法回画布**（实测 T7）

  同一份 HTML 从设计页下载有内嵌 PNG，文档历史下载变成空 src。历史入口没传原图；生成结果又替换了设计画布，点击复用仍在结果预览。图片增删后原云端授权也不会自动取消。

  **改造：** 让两个入口使用同一份“工程版本＋素材引用”导出器，按稳定素材 ID 绑定，缺图标出位置。分离“画布 / 预览 / 代码”，复用默认回可编辑画布；修改素材使授权失效。

  **验收：** 含图网页两个入口导出的图片字节一致，离线可看；删掉首图不会把下一张错绑，复用后可继续拖动；换图后需重新授权。

  **定位：** [WebDesigner.tsx:84](../kb_qa_system/frontend/src/components/workbench/WebDesigner.tsx#L84) · [WebDesigner.tsx:187](../kb_qa_system/frontend/src/components/workbench/WebDesigner.tsx#L187) · [DocumentTasks.tsx:125](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L125) · [DocumentArtifact.tsx:64](../kb_qa_system/frontend/src/components/workbench/DocumentArtifact.tsx#L64) · [webDesignerOutput.ts:13](../kb_qa_system/frontend/src/components/workbench/webDesignerOutput.ts#L13)

- [ ] **12　大图挤占整个工作台，储存失败不易恢复**（源码）

  对话、PPT、文档任务和图片共用 128 MiB 图片预算，快照 192 MiB。每次保存序列化整库并排队加密；同一素材在任务和设计中重复计量。部分结果生成后才保存，锁库最终写失败仍使用上次快照。

  **改造：** 立即增加容量仪表、生成前估算、未落盘标记和可另存结果；分阶段改为加密素材按内容去重、任务分片、带版本的原子提交。迁移前保留可回滚旧库。

  **验收：** 近满库生成、并发保存、磁盘不足、锁定再解锁，旧成果可读，未保存版本有提示；重复引用只占一份原图，删除引用不误删共享素材。

  **定位：** [workbenchCapacity.ts:5](../kb_qa_system/frontend/src/services/workbenchCapacity.ts#L5) · [privateVault.ts:131](../kb_qa_system/frontend/src/services/privateVault.ts#L131) · [workbenchStore.ts:984](../kb_qa_system/frontend/src/store/workbenchStore.ts#L984) · [workbenchStore.ts:1025](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1025) · [workbenchStore.ts:1312](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1312)

- [ ] **13　长对话和长材料到边界只能重开**（源码）

  98 条历史消息或累计文本超过 20 万字符会阻断后续发送。工作台把全部历史附图反复放入请求，桌面和转发的 6 MiB 限制可能先到。文档允许输入 10 万字符，但转发单条消息也限 10 万，封装后可能超限。

  **改造：** 按选中连接预估最终字节和上下文，显示将发送的消息、图片和遗漏范围。提供带摘要续聊、仅本次图片、分段读文与保留原文分支。

  **验收：** 多轮带图后可以切为纯文字追问；10 万字符材料能在提交前分段，用户可核对范围；历史不被静默裁剪。

  **定位：** [workbenchStore.ts:1246](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1246) · [workbenchStore.ts:1263](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1263) · [main.rs:95](../kb_qa_system/frontend/src-tauri/src/main.rs#L95) · [private_models.py:146](../kb_qa_system/backend/app/api/routes/private_models.py#L146) · [private_model.py:14](../kb_qa_system/backend/app/schemas/private_model.py#L14) · [document.ts:37](../kb_qa_system/frontend/src/officeTasks/document.ts#L37)

- [ ] **14　资料库与阅读器能力割裂**（源码）

  本地文档直接打开仅 Markdown，文档任务另有 PDF、DOCX、PPTX、XLSX、CSV 等导入；加密资料库限 20 份、每份 10 万字符，保存解析文本。云端单文档问答明确提示截断，但正文只取前 5 万字符。

  **改造：** 统一“最近资料 / 添加 / 引用”，标清文本快照与原件，允许多选、更新、页段定位和按块检索。用户自行决定是否保存原件，保留本地和云端隔离。

  **验收：** 重新打开可继续读 PDF 和 Word，不需重选原文件；问题答案只在文末时能引用正确页段；未授权时本机资料不外发。

  **定位：** [LocalMarkdown.tsx:31](../kb_qa_system/frontend/src/components/workbench/LocalMarkdown.tsx#L31) · [DocumentTasks.tsx:146](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L146) · [workbenchStore.ts:1853](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1853) · [vaultBackupSchema.ts:81](../kb_qa_system/frontend/src/services/vaultBackupSchema.ts#L81) · [document_chat.py:426](../kb_qa_system/backend/app/api/routes/document_chat.py#L426)

- [ ] **15　直接调用、转发和账号视觉能力没有统一入口**（源码）

  自购直连的文档授权文案仍写“经应用服务端”；图表识图只列个人连接；工作台账号补全选择文本客户端，服务端文档管道另有视觉客户端。仅配置服务端视觉模型不能推断所有识图入口可用。

  **改造：** 按模型用途统一显示可选连接、已验证能力、接收方和授权摘要。账号提供显式视觉路由；支持多模态的文本连接可明确选择，能力未知允许试用。

  **验收：** 只配账号视觉模型的用户可完成图表识别；直连、转发、本机和账号各自文案与请求路径一致，选择不会静默改变。

  **定位：** [DocumentTasks.tsx:152](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L152) · [workbenchModel.ts:128](../kb_qa_system/frontend/src/services/workbenchModel.ts#L128) · [ChartImageImport.tsx:19](../kb_qa_system/frontend/src/components/workbench/ChartImageImport.tsx#L19) · [workbenchStore.ts:1785](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1785) · [account_model.py:16](../kb_qa_system/backend/app/services/account_model.py#L16) · [image_processor.py:435](../kb_qa_system/backend/app/services/document_pipeline/image_processor.py#L435)

## P1 · 第二批：批量、编排和协作

- [ ] **16　批量上传一次全发，部分文件失败后消失**（源码）

  选择和拖放都逐个并发启动，进度与取消按文件名匹配，冲突弹窗只存一个，失败项约 3 秒后移除。服务端默认每人 2、全局 4 个未完成文档，忙时返回 429/503；并不等于实际 worker 数。

  **改造：** 按上传 ID 建待处理队列，限制在途量，保留失败和同名冲突，遵守 Retry-After。状态未知先查是否已受理；用幂等标识避免重复写入。

  **验收：** 一次选 10 个文件，含同名和重复内容，模拟繁忙与取消；逐条可见结局，只重试未受理项，无串进度或重复文档。

  **定位：** [UploadZone.tsx:201](../kb_qa_system/frontend/src/components/documents/UploadZone.tsx#L201) · [UploadZone.tsx:224](../kb_qa_system/frontend/src/components/documents/UploadZone.tsx#L224) · [UploadZone.tsx:259](../kb_qa_system/frontend/src/components/documents/UploadZone.tsx#L259) · [config.py:120](../kb_qa_system/backend/app/core/config.py#L120) · [document_queue.py:98](../kb_qa_system/backend/app/services/document_queue.py#L98)

- [ ] **17　并发满时只有拒绝，定时任务之间还会互相等**（源码）

  桌面多条模型路径共用 3 个请求名额，达到即报错。单次文档 120 秒、工作流 12 分钟；定时轮询逐项等待，上一条耗时或失败可推迟后续项。服务端有分布式并发限制，满额直接 429，不能据此断言已经发生多人饥饿。

  **改造：** 区分本机、共享模型、文档 worker 和生图预算。按用户轮转，交互与后台分级；空闲允许借用可用 worker，有人排队后下一个释放的名额优先给等候者。固定超时拆为排队、执行和无进展超时。

  **验收：** A 独占空闲资源时 B 到达，下一可用名额能分给 B；一条定时任务失败不挡下一条。记录分用户等待 P95、拒绝、取消和重复执行率。

  **定位：** [workbenchStore.ts:240](../kb_qa_system/frontend/src/store/workbenchStore.ts#L240) · [workbenchStore.ts:318](../kb_qa_system/frontend/src/store/workbenchStore.ts#L318) · [workbenchStore.ts:1342](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1342) · [workbenchStore.ts:1630](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1630) · [request_concurrency.py:140](../kb_qa_system/backend/app/services/request_concurrency.py#L140)

- [ ] **18　事件只改时间，无法可靠接续上一份成果**（源码）

  内建发送点为保存参考资料、完成待办及文档生成路径，任务事件不覆盖所有工具。触发只传名字，记录只有一个 nextRunAt；开始时仍使用预存输入。等待授权或执行中没有独立积压记录。

  **改造：** 给事件独立 ID、来源类型、任务与成果引用，支持字段映射、去重、合并选项及防自触发。执行时复核权限，默认不夹带全文。

  **验收：** 连续完成 A、B 两份文档，下一步能分别取得正确版本；第三份在等待授权时可见待处理状态，同一事件重放不重复写入。

  **定位：** [workbenchStore.ts:895](../kb_qa_system/frontend/src/store/workbenchStore.ts#L895) · [workbenchStore.ts:1375](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1375) · [workbenchStore.ts:1862](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1862) · [workbenchStore.ts:340](../kb_qa_system/frontend/src/store/workbenchStore.ts#L340) · [schedule.ts:64](../kb_qa_system/frontend/src/workflows/schedule.ts#L64)

- [ ] **19　长任务看似一个入口，运行能力和历史仍分开**（源码）

  流程编排与自主多步骤由两个视图承载；现有流程有函数、分支、有界循环、续跑，但输入主要为参考文本与 CSV，节点没有原生的 PPT 工程、生图结果、文件导出端口。工作流 12 节点、6 个模型步骤、最多 30 次模型请求，客户端关闭后不能常驻执行。

  **改造：** 统一运行中心和检查点，增加带类型的文件、图表、图片及结构化输出端口。运行前展示预计调用数、超限节点和设备要求。先支持本机可恢复，再考虑用户授权的后台执行。

  **验收：** “读表→智能体判断→制图→生成演示→导出”可查看每步产物；失败从指定步骤续跑，不自动重放外部副作用。

  **定位：** [OfficeTasks.tsx:12](../kb_qa_system/frontend/src/components/workbench/OfficeTasks.tsx#L12) · [definition.ts:5](../kb_qa_system/frontend/src/workflows/definition.ts#L5) · [definition.ts:37](../kb_qa_system/frontend/src/workflows/definition.ts#L37) · [definition.ts:167](../kb_qa_system/frontend/src/workflows/definition.ts#L167) · [Workflows.tsx:363](../kb_qa_system/frontend/src/components/workbench/Workflows.tsx#L363)

- [ ] **20　合法本地流程可能无法发布到组织**（源码）

  本机最多允许 66 条边，组织模板接口最多 32 条。同一流程本机能保存，分享时才发现不兼容；共享依赖还受作用域、版本和审批约束。

  **改造：** 共享同一版本的流程约束；发布前列出不兼容节点和依赖，提示如何替换。本机 MCP 保留本机授权，不能把本机参数带入共享包。

  **验收：** 具备 12 个节点、33 条有效连线的无环流程在保存、导入和分享前获得一致结论；缺失依赖定位到具体节点。

  **定位：** [definition.ts:75](../kb_qa_system/frontend/src/workflows/definition.ts#L75) · [organizations.py:306](../kb_qa_system/backend/app/api/routes/organizations.py#L306) · [portable.ts:15](../kb_qa_system/frontend/src/workflows/portable.ts#L15) · [agents.py:71](../kb_qa_system/backend/app/api/routes/agents.py#L71)

- [ ] **21　多组织资源混在一起，旧资源可能查不到**（源码）

  共享智能体前端一次取 100 条，能力仓库服务端也只取前 100 条，无后续翻页。云文档筛选提供我的、公共、可访问；选库问答按可访问范围，不能直接限定一个组织。成员页面各组织退出按钮又使用当前选中组织的管理员人数。

  **改造：** 按作用域分页、搜索并标明归属；上传目标、列表范围、问答范围分别可见。退出资格按对应组织返回，更新成员后刷新列表与审批。

  **验收：** 加入两个组织，分别有同名资料；可只搜一组、只问一组，翻到第 101 个资源。切换选中组织不影响另一组的退出资格，退组后刷新可见项。

  **定位：** [agents.ts:6](../kb_qa_system/frontend/src/api/agents.ts#L6) · [agents.py:97](../kb_qa_system/backend/app/api/routes/agents.py#L97) · [capabilities.py:67](../kb_qa_system/backend/app/api/routes/capabilities.py#L67) · [documents.py:671](../kb_qa_system/backend/app/api/routes/documents.py#L671) · [DocumentLibraryPicker.tsx:82](../kb_qa_system/frontend/src/components/chat/DocumentLibraryPicker.tsx#L82) · [OrganizationsPage.tsx:139](../kb_qa_system/frontend/src/pages/OrganizationsPage.tsx#L139)

- [ ] **22　低质量文档看似已处理，却无法问答或自助补救**（源码）

  任务状态接口将 low_quality 作为处理结束；RAG 可访问集合及库内单文档问答要求 completed。列表和预览只给 failed 显示重新处理，后端重处理入口本身有更宽的状态范围。

  **改造：** 分别显示“解析完成”和“可用于问答”。给有管理权的用户显示原因、抽取预览、重新解析或替换文件入口，普通成员可以请求管理员处理。

  **验收：** 低质量扫描件明确显示为何不能问；修正后可重处理并恢复问答。未经复核不把低质量正文直接放进高可信回答。

  **定位：** [documents.py:1884](../kb_qa_system/backend/app/api/routes/documents.py#L1884) · [permission.py:129](../kb_qa_system/backend/app/services/permission.py#L129) · [document_chat.py:360](../kb_qa_system/backend/app/api/routes/document_chat.py#L360) · [DocumentPreview.tsx:418](../kb_qa_system/frontend/src/components/documents/DocumentPreview.tsx#L418) · [documents.py:1012](../kb_qa_system/backend/app/api/routes/documents.py#L1012)

## P1 · 第三批：让输出适合继续办公

- [ ] **23　智能体和 MCP 的结构化输入输出断在工具边界**（源码）

  当前智能体通过约定的 $tool JSON 最多调用 6 次；复杂本机 MCP 输入退为 arguments 字符串，输出映射到 result 文本。嵌套对象和列表难以直接传给下一节点，重连主要按工具名核对。

  **改造：** 按工具声明生成字段编辑器、样例试跑与结果预览，支持对象、列表和字段路径映射；保存契约指纹，更新后先展示差异再授权，保留文本兼容方式。

  **验收：** 用返回明细数组的模拟工具直接接表格节点；字段被改名能定位到映射处。涉及外部写入的步骤必须明确确认，续跑不自动重复。

  **定位：** [runtime.ts:19](../kb_qa_system/frontend/src/agents/runtime.ts#L19) · [runtime.ts:30](../kb_qa_system/frontend/src/agents/runtime.ts#L30) · [localMcp.ts:77](../kb_qa_system/frontend/src/services/localMcp.ts#L77) · [localMcp.ts:96](../kb_qa_system/frontend/src/services/localMcp.ts#L96) · [localMcp.ts:103](../kb_qa_system/frontend/src/services/localMcp.ts#L103) · [definition.ts:164](../kb_qa_system/frontend/src/workflows/definition.ts#L164)

- [ ] **24　Excel 读写被简化为一张小型文本表**（源码）

  导入读取首个可见表，遇公式会拒绝，最多 51 行含表头、12 列。文档生成的 XLSX 只转首张 Markdown 表格，目标表格路径写文本单元格；界面却建议复杂公式和多表使用 XLSX。

  **改造：** 先修文案。分离工作簿读取、选表选区、图表绘制和导出；为 XLSX 引入多表、数值、日期、格式及受控公式。遇公式让用户选择可信缓存值或手动修正并提示时效，保留安全文本模式。

  **验收：** 三张表、千行样例能选第二张的末段；导出后金额能求和，编号保留前导零，危险外部公式不执行，XLS 兼容范围明示。

  **定位：** [DocumentTasks.tsx:56](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L56) · [DocumentTasks.tsx:147](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L147) · [xlsx.ts:102](../kb_qa_system/frontend/src/officeTasks/xlsx.ts#L102) · [xlsx.ts:161](../kb_qa_system/frontend/src/officeTasks/xlsx.ts#L161) · [xlsx.ts:239](../kb_qa_system/frontend/src/officeTasks/xlsx.ts#L239) · [xlsx.ts:287](../kb_qa_system/frontend/src/officeTasks/xlsx.ts#L287)

- [ ] **25　选择模板或插入图片不等于文件里有该样式和图片**（源码）

  文档模板主要填充要求，参考文件提取文本。DOCX 导出只传正文、标题和样式；Markdown 图片转成描述，上传原图没有交给导出器。PPT 自定义区域仍共用每页单个图片槽。

  **改造：** 明确“参考给模型”和“插入成品”两个动作，文档结构保留资源 ID、位置与图注。增加模板槽映射、逐页预览、溢出提示和多图片绑定；复杂模板先列保真范围。

  **验收：** 示例 Word 有真实图片、图注和分页；PPT 一页两处显示不同素材，文字可编辑。只选为参考的图不会被意外写入文件。

  **定位：** [DocumentTasks.tsx:135](../kb_qa_system/frontend/src/components/workbench/DocumentTasks.tsx#L135) · [workbenchStore.ts:1893](../kb_qa_system/frontend/src/store/workbenchStore.ts#L1893) · [docx.ts:44](../kb_qa_system/frontend/src/officeTasks/docx.ts#L44) · [pptxDesign.ts:44](../kb_qa_system/frontend/src/officeTasks/pptxDesign.ts#L44) · [pptxDesign.ts:68](../kb_qa_system/frontend/src/officeTasks/pptxDesign.ts#L68)

## P2 · 完成主路径后，提升容量、复用和可运维性

- [ ] **26　图表与原始数据缺少可重复的加工步骤**（源码）

  支持图片识别成可编辑草稿、CSV/XLSX 导入、SVG/PNG 和工作簿下载；绘图仍限制 50 条、12 列、6 系列，格式化数字和缺失值常需在外部先整理。

  **改造：** 保留原始表、清洗规则与识别校对稿；选列后再聚合、筛选、换单位，标出无法确定的图片读数。可把校对表与图表直接用于文档。

  **验收：** 365 天数据按月聚合；空值、百分数和金额逐项提示；换图后可对照差异，导出总计与确认表相同。

  **定位：** [chart.ts:24](../kb_qa_system/frontend/src/officeTasks/chart.ts#L24) · [chart.ts:44](../kb_qa_system/frontend/src/officeTasks/chart.ts#L44) · [chart.ts:101](../kb_qa_system/frontend/src/officeTasks/chart.ts#L101) · [ChartTasks.tsx:200](../kb_qa_system/frontend/src/components/workbench/ChartTasks.tsx#L200)

- [ ] **27　本地知识库小批可用，大批缺少恢复与保护**（源码）

  当前本地索引上限为 100 份、提取文本 10 MiB、2,000 个片段。活动索引整体写入 IndexedDB；加密导出不等于运行索引加密。

  **改造：** 增加导入前估算、分批提交、失败清单与断点续建；支持按需加密本地索引。提升默认容量前先量低内存设备。

  **验收：** 批中一份异常可以跳过，重启接上未完成项；旧索引在新索引完成前可用。用户未启用时零下载，模型与云端索引始终分离。

  **定位：** [core.ts:13](../kb_qa_system/frontend/src/localKnowledge/core.ts#L13) · [storage.ts:30](../kb_qa_system/frontend/src/localKnowledge/storage.ts#L30) · [LocalKnowledgePage.tsx:100](../kb_qa_system/frontend/src/pages/LocalKnowledgePage.tsx#L100)

- [ ] **28　兼容性失败缺少可执行的下一步**（源码）

  生图各端解析对结果数量和地址有边界，例如桌面和浏览器对部分响应只接受恰好一项、地址最长 2,048。桌面和服务端已有受控重定向，浏览器直连仍拒绝重定向。4K 画布可选不能证明端点支持。

  **改造：** 按连接保存已验证的格式、尺寸、参考图、同步或异步响应能力。分阶段显示被拒原因、可尝试路径和脱敏诊断；支持多结果逐项接收，地址限制按实际兼容样本调整。

  **验收：** 用合成多结果、长签名链接、异步待取回、重定向和过期响应验证；有效图能单独保存。保留逐跳网络校验、容量保护与凭据隔离，不记录带签名 URL。

  **定位：** [imageRequest.ts:41](../kb_qa_system/frontend/src/services/imageRequest.ts#L41) · [workbenchModel.ts:74](../kb_qa_system/frontend/src/services/workbenchModel.ts#L74) · [workbenchModel.ts:104](../kb_qa_system/frontend/src/services/workbenchModel.ts#L104) · [local_images.rs:80](../kb_qa_system/frontend/src-tauri/src/local_images.rs#L80) · [local_images.rs:109](../kb_qa_system/frontend/src-tauri/src/local_images.rs#L109) · [provider_image.py:127](../kb_qa_system/backend/app/core/provider_image.py#L127)

- [ ] **29　本机文件、笔记与云提醒缺少统一的状态说明**（源码）

  文件整理只处理用户选择的平面目录，批次上限 500 个、256 MiB；编辑单文件 256 KiB。笔记有本机草稿，邮件提醒需要账号和服务端能力。切换设备或恢复备份不会自动恢复目录权限或改变服务器投递状态。

  **改造：** 按需展示本机/服务器标识。大目录先预览并分批，失败项可单独复查；本机事项单独显示关联提醒及上次同步时间，服务不可用仍可保存本机草稿。

  **验收：** 混合大小文件显示可处理、跳过、待授权及原因；中断后能核对已处理项，未选目录不访问。提醒结果未知时不引导重复发送。

  **定位：** [FileOrganizer.tsx:148](../kb_qa_system/frontend/src/components/workbench/FileOrganizer.tsx#L148) · [organizer.rs:12](../kb_qa_system/frontend/src-tauri/src/organizer.rs#L12) · [PersonalItems.tsx:58](../kb_qa_system/frontend/src/components/workbench/PersonalItems.tsx#L58) · [ServerReminders.tsx:194](../kb_qa_system/frontend/src/components/workbench/ServerReminders.tsx#L194) · [WorkbenchBackup.tsx:48](../kb_qa_system/frontend/src/components/workbench/WorkbenchBackup.tsx#L48)

- [ ] **30　备份入口多，恢复后能用什么不够直观**（源码）

  工作台整库替换、本地知识库备份、管理员数据库快照、离线联合恢复是不同对象。默认工作台备份不带模型密钥和本机 MCP 参数；应用能解锁不等于所有任务能运行。

  **改造：** 提供恢复范围对照、只读预检和恢复后待办：缺少的连接、包、文件、索引、权限和待续跑任务。引入旧版本迁移试读，保留原库与失败报告。

  **验收：** 隔离目录用不含凭据的备份恢复，历史可读，可逐项重新绑定且没有自动外发；数据库快照明确提示未覆盖上传卷，不能以单库验证替代联合恢复。

  **定位：** [WorkbenchBackup.tsx:42](../kb_qa_system/frontend/src/components/workbench/WorkbenchBackup.tsx#L42) · [WorkbenchBackup.tsx:48](../kb_qa_system/frontend/src/components/workbench/WorkbenchBackup.tsx#L48) · [BackupRecoveryPage.tsx:92](../kb_qa_system/frontend/src/pages/BackupRecoveryPage.tsx#L92) · [vaultBackup.ts:78](../kb_qa_system/frontend/src/services/vaultBackup.ts#L78) · [storage.ts:24](../kb_qa_system/frontend/src/localKnowledge/storage.ts#L24)
