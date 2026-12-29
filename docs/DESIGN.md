# 运行设计

## 组件与启动

[main.ts](../main.ts) 在 `onload()` 中加载设置，注册设置页、工作台、状态栏、五条命令和文件菜单，随后异步调用 `ensureRuntime()`。并发调用共享同一个初始化 Promise。界面通过 `SettingsPort` 和 `WorkbenchPort` 访问当前运行时，重置后由主入口重新连接订阅。

[PluginRuntime](../src/runtime.ts) 装配各模块，依次启动笔记索引、预载提示词、加载向量和重复对、读取合并检查点与草稿，最后初始化队列。提示词或向量加载返回错误时记录警告。启动抛出异常时，主入口释放该实例。

| 模块 | 主要职责 |
| --- | --- |
| [src/shared/](../src/shared/) | `types.ts` 定义数据类型和接口，`stages.ts` 定义写作阶段与章节标题，`utils.ts` 提供名称规范化、哈希和结果处理等工具。 |
| [src/llm/](../src/llm/) | `LlmClient` 解析任务配置、发起聊天与嵌入请求。`protocols.ts` 处理各协议的请求与响应，`stream.ts` 解析流，`errors.ts` 归类错误并计算重试间隔。 |
| [src/storage/](../src/storage/) | `SettingsStore` 校验并串行保存设置。`NotesStore` 读写笔记，`CruidIndex` 维护 CRUID 与文件路径映射。`VectorStore`、`DuplicateStore`、`Logger` 分别管理向量、重复对与日志。 |
| [src/content/](../src/content/) | `PromptService` 加载和渲染模板，`schemas.ts` 生成 JSON Schema 并手写校验模型输出，`renderer.ts` 渲染 Markdown、处理公式与引文。核查问题与补丁分别由 `verify-issues.ts` 和 `patch.ts` 处理。 |
| [src/workflows/](../src/workflows/) | `TaskQueue` 调度任务。`CreateExpandWorkflow`、`VerifyCardsWorkflow`、`DuplicateMergeEngine` 注册各自的执行器，负责写作与拓展、核查与制卡、合并草稿与提交。 |
| [src/views/](../src/views/) | 工作台和状态栏订阅运行状态，设置页和弹窗通过端口提交操作。 |

插件没有外部 npm 运行时依赖。笔记读写使用 Obsidian 的 `parseYaml`、`stringifyYaml`、`processFrontMatter` 与 `Vault.process`。普通 JSON 请求默认走宿主 `requestUrl`，流式请求按设置走 Node HTTP 或渲染进程的 `fetch`。

## 设置页与工作台

`CRSettingsTab` 继承 `PluginSettingTab`，在 `display()` 中用原生 `Setting` 行渲染服务、任务模型、目录、索引与核查、执行选项和维护操作。`ProviderEditorModal` 编辑服务并测试连接，`TaskOverrideModal` 为任务参数提供继承、覆盖和显式省略三种选择。

`WorkbenchView` 继承 `ItemView`，分区渲染新建概念、当前笔记、任务队列和相似笔记。拓展和修订共用内联面板，修订草稿与生成中的修订/核查修复状态均按笔记路径隔离，切到其他笔记时后台失败改用通知提示，避免干扰当前视图。`QuickCreateModal` 使用 `SuggestModal`，确认、补丁审阅和合并使用原生 `Modal`。`StatusBarController` 显示队列、相似笔记及待恢复合并的计数。

## 创建与阶段提交

`CreateExpandWorkflow` 直接请求概念识别。确认创建时检查标签与写作配置、同类型重名和目标路径，创建 `seed` 笔记，将概念、目录方案和自动核查选项放入一个写作任务。

[阶段目录](../src/shared/stages.ts) 为五种类型定义共 14 个写作阶段。执行器按类型顺序调用模型，首个核心阶段可附加 `<vault_context>`，其中含最多两个父节点的定义和边界摘录，以及最多 60 个同类型名称，优先选共同上级的节点。

每个阶段通过校验后，执行器取得文件锁，重读笔记并按二级标题替换本阶段章节。`NotesStore.replaceIfUnchanged` 在 `Vault.process` 中比较全文，接受预期快照或已经写入的目标内容。全部阶段完成后，种子转为 `draft`，执行器再将标签任务入队，并按配置刷新向量、发起自动核查。

拓展从当前笔记的结构章节提取候选。`findSameNameNote` 按类型比较规范化的中英文名与别名，自动改写链接时还检查英文名是否冲突。已有笔记可修正链接，仅在缺少上级且不会成环时提议补入当前笔记。新节点复用创建流程。

## 核查、修订与卡片

`VerifyCardsWorkflow` 为核查和制卡分别准备正文快照并入队。核查结果由 `NotesStore.writeVerifiedReport` 在最新正文中替换或追加报告标记块，更新状态为 `evergreen`。卡片任务按 `computeCardsTargetPath` 计算镜像路径，收到完整结果后一次写入或追加到 `-decks.md`。

核查修复与局部修订复用写作模型，关闭联网和续传。`locatePatches` 在 frontmatter 和核查报告以外的正文中检查原文唯一性及区间重叠。`PatchReviewModal` 提交勾选的修改，`applyPatchesAtomically` 在 `Vault.process` 内核对生成前的全文快照。启用语义索引时，成功应用补丁后在后台刷新该篇向量。

## 语义索引与重复候选

`CreateExpandWorkflow` 串行刷新 `draft` 和 `evergreen` 笔记。补齐时跳过已有 `sourceHash` 的条目。重建或单篇刷新时，嵌入配置、模型和维度兼容且索引文本的 SHA-256 一致即可复用向量。

`VectorStore` 将 L2 归一化的向量按元数据条目顺序连续存为 `Float32Array`。加载时核对二进制字节数是否等于条目数 × 维度 × 4，闲置五分钟后释放缓冲区。二进制文件或元数据缺失时，若存在旧索引 `data/vectors/index.json`，则尝试迁移 `data/vectors/<类型>/<UID>.json` 中的有效向量。迁移保留原文件，设置页提供「清理旧版向量」。

开启重复检测后，新向量按同类型点积搜索相似笔记。调整阈值或重新开启检测时，运行时先刷新可见候选，再防抖 250 毫秒调用 `VectorStore.findAllPairs`，全程使用本地向量。`DuplicateStore.replaceAllPairs` 更新待处理对并保留已忽略记录。

`getPendingPairs` 用 `createDuplicateHierarchySnapshot` 从 Obsidian 元数据缓存构建层级图。frontmatter 的 `parents` 指向上级，正文二级标题「子领域」「子议题」「子理论」下的链接指向下级，也识别对应的「下属」标题。读取列表时沿两类关系追溯祖先，隐藏直接或隔代上下级，按相似度降序返回其余达标的待处理对。笔记索引发出变化通知时重新检查可见列表。

## 合并提交与内容保护

`DuplicateMergeEngine` 预览影响范围，将草稿生成任务入队。草稿保存两篇源笔记的内容哈希、合并正文和元数据。`dropAncestorParents` 去除重复或已有更具体上级的父项，互为祖先的节点均保留。运行时在启动和草稿任务完成时读取草稿。`MergeModal` 用 `analyzeMergeReview` 提示可能遗漏的原文与事实。

确认合并时，启用语义索引的运行时先检查嵌入配置。引擎重读两篇笔记，哈希变化时返回 `E321_MERGE_CONTENT_CHANGED`。校验通过后重新收集引用，保存确认快照、目标全文和链接修复计划，再分阶段写入主笔记、修复链接与 `parents`、核对冗余笔记并移入回收站，最后清理重复对、冗余向量和草稿。主笔记向量按设置在后台刷新。

多文件操作按检查点恢复。引用笔记在确认后被编辑时，引擎按当前正文重算链接替换，再通过 `replaceIfUnchanged` 逐文件提交。工作台可继续或放弃待恢复操作。

## 持久化

以下路径相对于插件目录。格式版本独立于插件版本。

| 路径 | 内容 |
| --- | --- |
| `data.json` | Obsidian 插件设置，使用 `loadData` 和 `saveData` 读写 |
| `data/queue-state.json` | 1.0.0，暂停状态、队列顺序与任务元数据 |
| `data/vectors.bin`、`data/vectors-meta.json` | 二进制向量及 2.0.0 元数据，包括配置、模型、维度和条目 |
| `data/duplicate-pairs.json` | 1.0.0，重复候选与忽略状态 |
| `data/merge-drafts/<pairId>.json` | 合并草稿 |
| `data/duplicate-merge-operations.json` | 1.0.0，合并检查点 |
| `data/app.log`、`data/app.log.1` | 运行日志及轮转副本 |
| `data/backups/` | [重置快照与人工恢复](RUNTIME_BACKUP_RECOVERY.md) |

队列文件只保存调度元数据。重载后，等待中的写作、核查和制卡任务可从当前笔记重建输入。原 `running` 任务转为 `interrupted`，重发前需确认，批量重试会跳过结果未知的请求。队列文件损坏或记录冲突时，队列保留原文件并停止写入。当上游返回 429 限流时，`LlmClient` 解析并尊重 `Retry-After` 响应头；`TaskQueue` 按阶段施加冷却（上限 60 秒）并在恢复期单并发探活，同一阶段连续 3 次限流失败且仍有同阶段排队任务时仅暂停该阶段并发出通知（其他阶段继续运行，暂停阶段集合持久化至 queue-state.json，支持按阶段或全局恢复），防止后续任务连锁撞墙。工作台「相似笔记」保留原阈值并将候选在本地分为「疑似重复」「跨分支启发」「同父并列」三组，支持按类型筛选与带确认的批量忽略；合并写入默认保留主笔记原 `name` 与文件名一致，并把其他别称并入 `aliases`。

## 构建与同步

[同步脚本](../scripts/sync-vault.mjs) 将构建产物和提示词同步到目标插件目录，逐文件比对 SHA-256。Windows 下脚本通过 Obsidian CLI 对已启用插件执行 `plugin:reload`。若 CLI 显示未启用，脚本用 `eval` 检查内存实例，兼容 `lazy-plugins` 已加载的插件，依次调用 `unloadPlugin` 和 `loadPlugin`。未加载时跳过重载。命令与参数见[开发环境](CLOUD_DEVELOPMENT.md#同步到本机笔记库)，宿主核验见[Obsidian 验收](OBSIDIAN_UI_TESTING.md)。
