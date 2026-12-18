# Agent Note: 持久历史的工作集 Session 内存

Status: implemented

[English](2026-12-16-working-set-session-memory.md) | 中文

## 问题

长期运行的 Host 会保留每个活跃 Session 的完整事件日志，并在历史或 Follow 读取时产生额外的完整副本。`ReadonlyArraySessionData` 持有每个事件体；`Session` 为 surface 派生再保存一个完整事件数组；`snapshotEvents()` 会保留完整快照；冷 [SessionObservation](../../../../packages/session-query/session-query/src/observation.ts) 在 `history()` 切页之前打开整份已存日志。JSONL 范围读取会解码整个产物，SQLite 的 read open 可能预热整个冷归档，缺失的 projection checkpoint 行会折叠完整日志。[上一项缓解措施](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.zh.md)的页字节预算限制单次编码响应，Gateway 的 backlog 背压限制排队帧，但两者都没有移除完整日志读取或持续保留。

故障的本质是内存与完整 Session 历史成正比，而不是与当前工作成正比。Gateway 的单帧上限曾作为补救方案被拒绝：它在 JSON 分配之后才检查，只会把本来可读的大记录变成无法打开的 Session。

## 决策

append-only 的持久 Session 日志仍然是完整权威。Host 内存是工作集：当前模型请求、当前 surface、活跃的 Turn 与 Step、已认领的 inbox 与待处理工具工作、当前 compaction 输入、活跃视图所需的 projections，以及正在进行的读取。驱逐释放的是内存中的事件体，绝不删除持久事件。

### 存储支撑的 Session 数据与释放

`ReadonlySessionData` 暴露异步 `readEvents()` 范围读取、`persistedEventCount` 与 `allEventsResident`；`SessionData` 增加可选的 `eventLog()` 钩子与 `releaseEvents(seqs)` 能力。存储暴露有界读取窗口的 provider 从存储服务已释放的事件体；没有该能力的数据保持完整常驻，而不是静默失去访问。[持久化 Session 数据](../../../../packages/session/session-data-persisted/src/data.ts)通过 [SessionPersistence](../../../../packages/session/session-persistence/src/index.ts) 的读取窗口实现存储支撑的读取与释放。

基于数组数据构造的 Session 通过 `eventLog()` 共享实时底层数组，不再保留第二份完整事件数组。`Session` 保留 cursor 与 surface 派生；同步 `eventAt()` 和 `snapshotEvents()` 遇到已释放事件体时抛出 `SESSION_EVENT_UNAVAILABLE`，而 `readEvents()` 从存储返回它。compaction replacement 或 tool-result prune 只在其 replacement 已提交且持久化、当前 surface 不再引用原始事件之后，释放准确的原始 sequence。`Session.releaseRetiredEvents(seqs)` 拒绝当前或越界位置；对拥有自己重放副本的 Session 或没有存储支撑释放能力的数据不执行释放并返回失败；成功释放后丢弃派生的 message 缓存。`compaction-basic` 与 tool-result pruner 是生产中的释放路径。历史页、由 `readEvents()` 构建的 fork 前缀，以及新进程恢复都返回每个事件；派生的 LLM surface、request header、request context 与 tool history 与新恢复结果一致。

需要已释放事件体的 state cell 不会折叠常驻窗口。`SessionDataService` 对该 key 报告 `SESSION_STATE_HISTORY_UNAVAILABLE`，而不是返回部分 state；projection checkpoint 在读取打开时播种 cell，已注册的 projection 对常驻事件与新追加事件继续增量前进。

### 有界已存历史读取

`SessionPersistence.openReadWindow` 返回固定在一个 header、继承 cut 与已存事件计数上的窗口；后端无法服务时返回 `undefined`。打开不获取写所有权，也不物化完整日志；之后表示形式变化会使读取以 `SessionReadWindowUnavailableError` 拒绝。JSONL provider 服务 current-format、未 seed、Zstandard 编码的日志，包括活跃写者的持久前缀，并对 torn tail 与历史 generation 回退。SQLite 直接服务内联行，不做 read-open 预热，并拒绝已归档行。

人类历史页走 `HistoryController.events`。普通冷 Session 首先尝试钉住的已存窗口；有界反向读取沿用现有的消息、Turn、source 组与编码字节切分规则，并跨块读取以补齐 source 组。需要跨事件 surface 或 projection 校验的记录，在钉住前缀上使用 `validateStoredHistorySurface`。不可用窗口、校验失败、活跃 Session 与不支持的产物回退到完整 observation 路径；它们绝不产生缩短的页面。Follow opening 获取精确 observation；对具有有限读取窗口的当前未 seeded 日志，该观察在流式读取期间折叠每个活跃状态与 surface，而不物化日志，并且只在事件图的估算大小不超过固定上限时保留事件体。message-projection 事件、不可用窗口、折叠进行期间登记的状态，以及缓存流式基线之后登记的状态会回退到完整读取。流式观察拥有其读取窗口：淘汰、替换、迟到状态重流或未缓存租约结束会关闭它；被钉住的条目保持窗口打开直到最后一个租约释放，被实时接入或中止丢弃的流立即关闭。Follow 随后在该 observation 上通过钉住范围窗口切出 opening 记录。`HistoryController` 把 `historyPageBytes` 用作软预算：固定 follow 字段绝不拆分，单条记录或 append-origin source 组超出预算时整体发送。

### 软内存压力

`@deepseek-ai/dsh-memory-pressure` 按 V8 堆上限采样 `process.memoryUsage().heapUsed`，并以滞回（默认 `softHeapRatio` 0.8、`resumeHeapRatio` 0.7）发出 `memory-pressure/transition`。没有 Node 堆 API 的 Host 运行时（例如 WebWorker preview）以零值 `normal` 快照激活，且不启动计时器。基础 bundle 挂载该服务，由消费方决定响应：

- [Gateway](../../../../packages/api/gateway/src/pressure.ts) 的 stream server 把压力闸门绑定到已接受的流连接。压力为 `soft` 时暂停源生产，恢复 `normal` 时继续；已接受的连接、监听器与当前 transform 保持不变。
- [`SessionQuery` 观察缓存](../../../../packages/session-query/session-query/README.zh.md#observation-cache)在压力为 `soft` 时驱逐每个未钉住的已准备 observation，在压力持续期间跳过缓存新 observation，并按需重新加载被驱逐的 Session。其 LRU 容量仍在正常运行时约束缓存。
- compaction 淘汰的事件体只通过上述已提交且持久化的路径释放；压力切换不直接释放事件体。

预算仍然是 Session 存储的缓存与队列控制。`historyPageBytes` 仍是软页面预算：单条记录或 append-origin source 组超过它时，仅在仍处于硬上限 `historyRecordBytes`（默认 32 MiB）内才整体发送。所选记录或 source 组超过该硬上限时，分页或 follow opening 以结构化 `session/history-record-too-large` 错误失败；错误点名 Session、上限，以及是记录还是 source 组超限，绝不截断或缩短返回。该上限在所选页面读取完成后检查，因此崩溃规模的记录仍可能先被 Host 读取器物化再返回错误；目前还没有读取前记录上限、引用或分块投递，这一物化残余项仍明确保留。

### Provider 请求上限与压缩

模型请求在提供方边界受约束，而不是由 Gateway 帧上限兜底。每个 provider 路由都有 `maxRequestBytes`（默认 32 MiB）：DeepSeek 适配器在请求扩展合并后测量最终序列化 JSON 请求体，pi-ai 适配器在派发前的 `onPayload` 钩子中测量完整提供方载荷；两者都包括系统提示词、工具声明、图片与消息 JSON。超过路由上限时，在任何 HTTP 请求前抛出携带 `requestBytes` / `maxRequestBytes` 的 `REQUEST_TOO_LARGE` 错误。该 code 不是默认重试选项，`dsh-llm-retry` 也不会对它应用 always-mode 回退重试；只有记录持久进展的下游恢复（例如压缩）可以请求重试。`LlmResolvedModelInfo.maxRequestBytes` 把路由上限暴露给压缩；不经过 pi-ai payload 钩子的路由或传输仍不受这一硬保护。

压缩对自己发出的摘要请求负责。自动压力、模型切换压力、提供方确认的溢出恢复与手动压缩都会按接收摘要的路由解析出的上下文窗口预检范围选择：预留输出 token、请求头开销与 1,024-token 余量，输入预算约为窗口的 90%；测量路由与摘要路由相同时复用已解析元数据，上一个或显式配置的摘要路由则自行解析元数据。容量缺失或元数据解析失败时跳过预检，直接调用 `compactRegion` 的调用方仍自行给出范围。任何以 `REQUEST_TOO_LARGE` 或 `CONTEXT_WINDOW_EXCEEDED` 形式失败的摘要请求，都会在同一个压缩事务内把所选范围向起点收缩，同时保持末端平衡边界并限制为最多六次本地尝试，复用同一事务与持久标记。`REQUEST_TOO_LARGE` 由适配器在提供方派发前拒绝，因此超限摘要尝试不会到达提供方；上下文上限失败可能来自提供方，并触发下一次更小尝试。若没有更小的平衡前缀能装下，则保留结构化上限错误且不写入检查点；Session 历史绝不被静默裁剪。

### 未完成的 Assistant 输出

提供方失败、取消与进程重启被区分为不同结果，未完成输出绝不进入模型历史。提供方失败把原始流写入 `assistant/attempt` 而不写 Assistant 消息；取消在存在输出时写入带 interrupted 标记的展示消息；崩溃使 Turn 以 `interrupted` 结束。Chat 与 Trajectory 在重试开始时清空可见草稿，并渲染暴露失败 code 与中断区别的重试行或中断行；Chat 的重试行也暴露流中失败原因。崩溃或提供方失败后不会自动续写，也不会把丢弃的部分文本拼入后续尝试：重试或继续由用户主动发起。失败的原始输出仍持久保留在模型记录之外，但重试后保留并展示该部分尝试尚未实现。这是内存修复之外的产品决策。

### 默认 Chat 与 Trajectory 内的摘要

[`@deepseek-ai/dsh-client-ui-chat`](../../../../packages/client/ui-chat/README.zh.md) 注册 Chat 作为 Conversation View，并把由 projection 支撑的 Summary 列表贡献给 [`@deepseek-ai/dsh-client-ui-trajectory`](../../../../packages/client/ui-trajectory/README.zh.md) 声明的 `conversation.trajectory.summary` 席位。Chat 仍是详细 transcript，并且默认打开；它通过 Session Controller 窗口向后分页到未加载的 Turn，并只在用户进入 Chat 时渲染 reasoning、工具调用与结果。Summary 列表读取 Host 的 `turnOutline` projection，按最新优先列出 Turn，并显示 prompt 与回复预览；每行通过 `turn` focus kind 在对应 Turn 打开 Chat。Summary 不贡献 Conversation target builder，也不渲染 reasoning 或工具详情；继承历史折叠时，它使用已加载的 Chat 轮次，而不是整日志 outline。

[`@deepseek-ai/dsh-client-ui-conversation`](../../../../packages/client/ui-conversation/README.zh.md) 按已保存的选择、被 volatile `ui-conversation.defaultView` Config 字段标记为 `fallback` 的已注册视图、Chat 的顺序解析活跃视图；`defaultView` 发布时默认为 `chat`。Chat 与 Trajectory 继续作为并存视图，Summary 位于 Trajectory 内而不是顶层 Conversation View，coding view 仍然隐藏 Trajectory 与代码差异。由于 Chat 与 Trajectory 同时注册，已开始的 Session 会显示视图行；header 的单视图紧凑模式只适用于只注册一个视图的部署。

## 验证

[大历史内存门禁](../../implemented/testing/2026-12-16-large-history-memory-gates.zh.md)在 `benchmarks/session-open` 中扩展了受限堆下的页面遍历、surface 释放保留、保留对照，以及完整日志负向对照。`session-open` 基准在 128 MB old-space 限制下运行 25-turn 与 100-turn 固定 fixture。页面遍历对 100-turn fixture 报告 50 页、602 条记录，常驻堆增长保持在 8 MB 以内；释放场景报告 `released: true`，100-turn 保留对照多保留至少 64 MB 堆；完整日志对照以非零退出并报告致命堆错误。现有的受限 phase、first-history 与 Agent-resume 用例仍在同一基准中。

[会话摘要浏览器场景](../../../../apps/web/tests/summary-conversation-view.e2e.ts)与[长历史摘要场景](../../../../apps/web/tests/summary-long-history.e2e.ts)覆盖默认打开 Chat、没有顶层 Summary 标签、Trajectory 内的 Summary 列表、最新优先的 Turn 行、打开 Summary 时不渲染 Chat transcript、在所选 Turn 打开 Chat，以及重载后保留该选择。`ui-conversation` 的视图选择测试覆盖已保存、配置默认、回退与钉住视图。Host 测试覆盖已存窗口读取、compaction 释放、close 后读取、恢复/fork 等价、压力切换、Gateway 暂停与观察缓存驱逐。受影响的 `ui-conversation`、`ui-chat` 与 `ui-trajectory` 包测试通过（140 个文件，2,451 个测试）。conversation、summary-long-history、large-record-histories、changed-files-turn、steering、auto-review-denial、navigation-panes、conversation-view-tabs、markdown-images 与 preview-boot Web 场景通过；直接受影响的五个场景在最终编辑后重跑通过（18 个测试）。本次视图调整没有重跑完整 Web 快照套件。

提供方请求上限与压缩收缩有单独的回归测试：`llm-deepseek` 与 `llm-pi-ai` 在任何 HTTP 请求前以 `REQUEST_TOO_LARGE` 拒绝超限序列化请求体、在精确边界按 UTF-8 字节计量，并在解析后的模型元数据中暴露 `maxRequestBytes`；`compaction-basic` 在同一个事务内收缩受请求与上下文上限约束的摘要范围，在不存在更小平衡前缀时保留结构化错误，并覆盖同路由溢出、显式摘要目标与手动压缩对摘要路由上下文的预检；`llm-retry` 确认 always 模式在没有持久下游进展时不重试 `REQUEST_TOO_LARGE`。受影响的 LLM、重试与压缩包测试通过（84 个文件、1,975 个测试），大历史内存基准在更新后的门禁下覆盖这些路径：首次历史与编码首次历史在 128 MB 下运行且常驻堆平稳，压缩后的首次历史在 128 MB 下运行，历史分页在 128 MB 下运行，冷激活在 192 MB 下运行。

Session Controller journal 套件覆盖 `historyRecordBytes` 硬上限：恰好达到上限的记录通过，超限记录在分页与 follow opening 都以 `session/history-record-too-large` 失败，各记录单独可容纳但 append-origin source 组超限时以 `kind: 'source-group'` 失败，且不截断历史。上述读后物化残余项没有对应的内存门禁。

## 考虑过的替代方案

**保留 Gateway 帧上限作为 OOM 修复。** 否决：它在帧字符串存在之后才检查，不能阻止它命名的分配，而且会把原本合法的大历史记录变成无法打开的 Session。

**只在 Chat 增加语义懒加载。** 对客户端传输和 UI 常驻数据有用，但不会移除 Host 的完整日志、冷 observation 副本或完整日志 projection 折叠。它不能单独作为 OOM 修复。

**在持久存储中删除或重写已压缩事件。** 否决：Session 日志是 append-only，历史、回放、fork、审计与格式迁移都依赖完整序列。只能释放内存驻留。

**只卸载空闲 Session，而不约束活跃 Session。** 不足以作为主要修复：正在使用的 Session 可以无限增长，且 Host Agent 的所有权没有客户端引用计数来单独驱动安全卸载。

**继续把页预算作为主要修复。** 它减少一次序列化响应；但仍从完整的日志 observation 开始，并保持活跃 Session 的驻留不变。

**一旦前缀持久化就释放任意历史前缀。** 第一个切片否决：持久前缀仍可能被当前 surface、在途读取、token metering、fork 或后注册 projection 引用。只释放已提交 replacement 淘汰的准确原始事件，先证明当前 surface 不变式；更宽的前缀驱逐仍然延期。

**通过折叠常驻窗口猜测已释放事件体。** 否决：只静默折叠常驻事件的 projection 或 state cell 会看起来完整却缺失历史。此类读取报告 `SESSION_STATE_HISTORY_UNAVAILABLE`，或显式读取存储。

## 延期工作

- **仅摘要的 Session 打开。** Session 打开仍加载一个有界原始历史页，Follow 仍为精确 projection baseline 获取 observation。尚未实现一种省略原始 conversation facet、同时保留实时 assistant 输出、审批、提问与 prompt-echo 行为的打开模式。
- **冷 Follow 激活内存。** 100-turn 冷激活仍保留完整可写 Agent Session 日志及其模型上下文：流式投影基线移除了重复的 observation 副本，但激活在 128 MB 与 160 MB 下仍以致命堆错误失败，需要 192 MB old-space 门禁。OOM 会终止 Host 进程而非返回可恢复的页面错误，不过持久 Session 日志不受影响，Turn 会以 interrupted 重新打开。
- **崩溃规模记录的物化。** 硬上限 `historyRecordBytes`（默认 32 MiB）会以 `session/history-record-too-large` 拒绝超过它的所选记录或 append-origin source 组，而不是整体发送；但检查发生在所选页面读取完成之后，Host 读取器和完整 observation 回退仍可能在拒绝前物化崩溃规模的记录。读取前记录上限、引用或分块历史投递仍延期。
- **保留失败尝试的展示。** 失败尝试的原始部分输出持久保存在 `assistant/attempt`，但 Chat 与 Trajectory 在重试时清空可见草稿，不渲染保留的部分尝试视图。上述产品决策保持重试与继续由用户发起；续写或部分 UI 方案仍延期。
- **通用内存边界。** 只释放 compaction 与 prune 淘汰的事件体；通用前缀或 log-only 驱逐、projection cache 的 storage domain 边界，以及释放后冷 token-meter 或 telemetry 重放仍是后续工作。Telemetry 历史捕获遇到已释放历史会记录警告并报告不可用；新的读取使用 `readEvents()`。
- **过渡期同步读取。** `eventAt()` 与 `snapshotEvents()` 仍为既有消费方保留，并在已释放事件体上以 `SESSION_EVENT_UNAVAILABLE` 失败；迁移方向由[同步读取弃用记录](2026-09-09-deprecate-synchronous-session-event-reads.zh.md)负责。

## 后果

- 活跃 Session 内存由工作集与显式释放事件体的数量约束，不再随完整历史日志增长。已释放事件体仍在持久存储中，可通过 `readEvents()`、历史页、fork、回放与恢复读取。
- 分页大 Session 不再需要完整的内存事件图：页面遍历在 128 MB old-space 限制下完成，而完整历史对照失败；常驻堆在历史增长四倍时保持平稳。
- 驱逐是保守的：只释放已提交且持久化的 replacement 所淘汰的准确原始事件。更宽的预算缓解来自暂停 Gateway 源生产与驱逐未钉住 observation，而不是删除历史。
- 冷 Follow opening 通过有限的已存读取折叠其投影基线，而不是物化完整日志，并且只在固定估算大小上限内保留事件体。冷 Agent 激活仍保留完整可写 Session 日志与模型上下文，因此激活比投影打开需要更多老生代。出厂 Chat 打开仍携带一个有界原始页。
- 模型请求字节在每个 provider 路由上于派发前以结构化 `REQUEST_TOO_LARGE` 失败强制校验，而压缩在同一 code 或上下文上限失败下收缩自身摘要范围；不发送超限摘要请求，也不为适配而丢弃历史。
- 超过硬上限 `historyRecordBytes` 的所选记录或 append-origin source 组不再发送，而是以 `session/history-record-too-large` 失败。崩溃规模的记录仍可能在该读后检查前被 Host 读取器物化，因此硬工作集保证需要大小感知读取器或分块投递。
- Web 默认仍以 Chat 为第一个视图，并把 Summary 列表移入 Trajectory；Chat 与 Trajectory 同时注册时显示视图行。coding view 继续隐藏 Trajectory 与代码差异。

## 相关

- [以字节为上限的 Session 历史页](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.zh.md)——本决策继续通过的先前预算与测试。
- [大历史内存门禁](../../implemented/testing/2026-12-16-large-history-memory-gates.zh.md)——受限堆页面遍历、释放保留与完整日志负向对照。
- [Session observation 与 projection 所有的客户端状态](../../implemented/architecture/2026-08-25-session-observations-and-projection-owned-client-state.zh.md)——本决策在改变历史 materialize 量的同时保留的精确读取 cut 与客户端状态所有权。
- [弃用对会话任意位置事件的同步读取](../../implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.zh.md)——使存储支撑的历史读取成为可能的 API 迁移方向。
- [会话数据是一项服务，请求态是在它之上定义的状态](../../implemented/architecture/2026-12-01-session-data-service.zh.md)——以有界读取与释放扩展的数据接缝。
- [Session 状态归属：SessionData 持有 Event Log 与 State Map，Projection 只产出视图](../../implemented/architecture/2026-12-07-session-state-ownership.zh.md)——在晚注册 projection 无法 hydration 时报告不可用、而不是折叠部分日志的 state-map 约定。
- [Session](../../../../docs/subsystems/session.zh.md)——append-only 事件权威、surface 派生与恢复语义。
- [Compaction](../../../../docs/subsystems/compaction.zh.md)——授权事件体驱逐的已提交 replacement 与 shadowing 语义。
- [Conversation](../../../../docs/subsystems/conversation.zh.md)——Chat 与 Trajectory 视图遵守的连续事件窗口与节点组装假设。
- [Session persistence](../../../../packages/session/session-persistence/README.zh.md)——句柄所有权、持久屏障与范围读取接缝。
