# Agent Note: 持久历史的工作集 Session 内存

Status: proposed

[English](2026-12-16-working-set-session-memory.md) | 中文

## 问题

长期运行的 Host 保留每个活跃 Session 的完整事件日志，并在历史或 Follow 读取时产生额外完整副本。`ReadonlyArraySessionData` 持有每个事件体；`Session` 为 surface 派生再保存一个完整事件数组；`snapshotEvents()` 会保留完整快照；冷 [SessionObservation](../../../../packages/session-query/session-query/src/observation.ts) 在 `history()` 切页前打开整份已存日志。JSONL 的范围读取仍会解码整个产物，SQLite 的 read open 可能预热整个冷归档，缺失的 projection checkpoint 行会折叠完整日志。[上一项缓解措施](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.zh.md)的页字节预算限制单次编码响应，Gateway 的 backlog 背压限制排队帧，但两者都没有移除完整日志读取或持续保留。

故障的本质是内存与完整历史成正比，而不是与当前工作成正比。Gateway 的单帧上限曾作为补救方案被拒绝：它在 JSON 分配之后才检查，只会把本来可读的大记录变成无法打开的 Session。

## 提案

- 保留 append-only 的持久 Session 日志作为完整权威。把 Host 内存改为工作集：[SessionData](../../../../packages/core/session-data/src/data.ts) 获得存储支撑的事件日志约定，包含钉住的持久水位、稀疏常驻窗口、异步范围读取，以及不会返回稀疏或静默缩短结果的流式扫描。没有活跃存储读取能力的 Session 保持完整常驻，而不是静默失去访问。
- 保留当前 LLM surface、活跃 Turn/Step、已认领 inbox 与待处理工具工作、当前 compaction 输入，以及活跃视图所需的 projections。只有在所属存储确认持久化、已提交 surface 不再引用该事件，且没有在途操作持有它之后，才释放事件体。持久 cut 授权驱逐，UI 渲染不授权。
- 先驱逐已提交 compaction replacement 或 tool-result prune 明确淘汰的原始事件。replacement 必须已提交且持久化，surface 不得引用原始事件，且没有在途操作持有该范围。通用前缀或 log-only 驱逐留待之后的切片。
- 移除重复的完整历史数组，而不是在它们之上叠加驱逐。`Session` 目前在 `SessionData` 之外保存自己的完整日志并从该数组推导 sequence；历史访问移交给 data 所有者的读取后，它需要显式的日志 cursor 和当前 surface 视图。
- 把历史读取与当前 surface 读取分开。只检查当前节点的同步消费方保留同步 surface accessor；任意历史 seq 使用范围读取或流式扫描。后注册的 projection 从存储或检查点异步 hydration，或报告不可用；只折叠常驻窗口绝不能看起来像完整结果。
- 为 [SessionPersistence 服务](../../../../packages/session/session-persistence/src/index.ts)增加可选的钉住读取窗口能力：`openReadWindow` 返回固定在一个 header、继承 cut 与已存事件计数上的窗口；后端无法服务时返回 `undefined`。打开不获取写所有权，也不物化完整日志；之后的表示变化会使读取以 `SessionReadWindowUnavailableError` 拒绝。JSONL 只解码与范围重叠的追加帧，并证明或流式读取中断 Turn closer 所需的尾部；SQLite 不为 read open 预热而直接服务内联行，并拒绝已归档行；历史 generation 先走回退路径。回退是正确的，但不是有界的。
- 通过有界反向读取提供人类历史页，沿用现有消息、Turn、source 组与字节切分规则，并在 source 组跨块时继续读取；所选记录需要完整日志 surface 校验的页面在存储层校验水位存在之前仍走完整 observation 路径。在钉住的 cut 上能够从精确检查点加有界后缀得到每个所需 wire key 之前，Follow 的精确 projection baseline 继续走当前路径；fail-soft hint 不是精确结果。
- 让默认 Web Chat 成为 Host 持有的分页摘要读取：用户消息、当前偏好显示的回复、状态与错误，以及详情引用。不要把消息内容做成整 Session 的 wire projection：每次 open 和 control baseline 都携带每个 wire key，新消息会重发整份摘要。详情使用独立的连续范围；原始事件窗口绝不挖洞。Session 打开目前总是保留原始 conversation facet，因此 summary-first 需要一种省略它、同时保留实时 assistant 输出、审批、提问和 prompt-echo 行为的打开模式。
- 把预算当作缓存和队列控制：压力下先驱逐缓存页，再释放符合条件的事件体，再通过现有背压暂停源生产，最后才延后昂贵的新工作。不要用语义大小阈值拒绝合法记录。当前模型请求是不可消除的工作集；如果超出 provider 或进程能力，在模型或 Context 边界报告，并保持 Session 与历史完整。

## 必要基础

- session-state registry 通过折叠完整常驻日志来创建缺失 cell；启用驱逐之前需要异步 hydration 或显式的不可服务状态。
- compaction marker 查找会扫描任意历史 seq，token metering 可以从 seq 0 重放，fork 前缀由同步快照构建，message projections 会检查历史位置。第一个驱逐切片之前，每一项都需要当前 surface 路径或存储支撑读取。
- 在 `close()` 之后仍保留的 Session 数据视图必须保存储读取能力；否则驱逐事件体会破坏现有的 read-after-close 约定。该能力需要独立于写租约的所有者。
- 精确 projection baseline 需要每个 wire key，包括 `summary: false` 的 key。projection cache 本身由其 storage domain 整表加载；约束该 cache 是最终内存包络中的独立工作。
- JSONL 没有序列索引或低成本事件计数，压缩产物是拼接帧。有界读取要么结构化扫描到所需帧，要么需要可重建且绝不修改已提交 generation 的辅助索引。

## 迁移顺序

1. 增加存储读取能力和钉住的历史窗口，然后迁移核心日志读取方和 projection hydration，但不启用驱逐。
2. 只对已提交 compaction replacement 淘汰的事件体启用驱逐，并带上持久确认与当前 surface 不变式。
3. 通过有界读取提供人类历史页与 Follow opening，同时为不支持的情况保留回退路径。
4. 增加 summary-first 默认视图与隔离的详情读取；保留原始 Chat 和 Trajectory 作为并存视图。
5. 约束 projection 缓存、剩余事件体类别与全局压力行为，并加指标。

## 考虑过的替代方案

**保留 Gateway 帧上限作为 OOM 修复。** 否决：它在帧字符串存在之后才检查，不能阻止它命名的分配，而且会把原本合法的大历史记录变成无法打开的 Session。

**只在 Chat 增加语义懒加载。** 对客户端传输和 UI 常驻数据有用，但不会移除 Host 的完整日志、冷 observation 副本或完整日志 projection 折叠。它不能单独作为 OOM 修复。

**在持久存储中删除或重写已压缩事件。** 否决：Session 日志是 append-only，历史、回放、fork、审计与格式迁移都依赖完整序列。只能释放内存驻留。

**只卸载空闲 Session，而不约束活跃 Session。** 不足以作为主要修复：正在使用的 Session 可以无限增长，且 Host Agent 的所有权没有客户端引用计数来单独驱动安全卸载。

**继续把页预算作为主要修复。** 它减少一次序列化响应；但仍从完整的日志 observation 开始，并保持活跃 Session 的驻留不变。

## 验收标准

- 一个较大的 current-format Session 能在装不下完整事件图的堆限制下打开，并能走完全部历史页，不出现按帧大小拒绝或 Session 无法打开。
- compaction replacement 持久化后，GC 释放被 shadow 的原始事件体，同时派生 LLM surface、request header、request context 与 tool history 与新恢复的 oracle 一致；旧历史、在旧 seq 的 fork 和新进程恢复仍返回每个事件。
- 有界持久化读取只解码请求范围及其所需帧，钉住 cursor，并对不支持的产物返回类型化回退或不可用，而不是缩短页面。
- Follow projection baseline 在钉住的 cursor 上精确；后注册的 projection 要么完整 hydration，要么报告不可用，绝不把常驻前缀 state 当作完整结果。
- 单条很大的用户消息、最终回答或工具结果仍可通过有界详情读取查看，绝不会仅因大小就让 Session 缺失或不可读。
- 内存基准包含保留旧完整日志路径并会在收紧堆限制下失败的负向对照，另含常驻内存不随历史日志体积增长的缩放检查。

## 风险

- 当另一个数组、快照、observation 缓存、projection cell、token-meter 重放状态或持久化缓冲仍引用事件体时，驱逐可能看起来成功。只有当这些所有者迁移后，才能在真实持久化上测量内存。
- 异步 projection hydration 会改变注册时序和晚到插件行为；把部分 state 当作真实结果比报告不可用更糟。
- 存储支撑的活跃 Session 会改变跨包 API 约定。同步 `eventAt` 与 `snapshotEvents` 必须被迁移，不能被改成静默返回空洞。
- JSONL 结构化扫描、压缩帧和历史迁移很复杂，可能把 OOM 换成缓慢或容易出错的读取。回退必须保持正确且可观察。
- summary-first 的 Chat 默认会改变打开行为、搜索与深链接语义以及实时 streaming。这是产品可见改动，需要自己的快照与 UI 验证。
- 不可消除的当前模型请求本身可能超出进程或 provider 能力。本提案移除的是随历史与重复副本增长的内存，不是工作集。

## 相关

- [以字节为上限的 Session 历史页](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.zh.md)——当前缓解措施与必须继续通过的测试。
- [Session observation 与 projection 所有的客户端状态](../../implemented/architecture/2026-08-25-session-observations-and-projection-owned-client-state.zh.md)——本提案在改变历史 materialize 量的同时保留的精确读取 cut 与客户端状态所有权。
- [弃用对会话任意位置事件的同步读取](../../implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.zh.md)——使存储支撑的历史读取成为可能的 API 迁移方向。
- [会话数据是一项服务，请求态是在它之上定义的状态](../../implemented/architecture/2026-12-01-session-data-service.zh.md)——本提案用有界读取能力扩展的数据接缝。
- [Session 状态归属：SessionData 持有 Event Log 与 State Map，Projection 只产出视图](../../implemented/architecture/2026-12-07-session-state-ownership.zh.md)——要求异步晚到 projection hydration 的 state-map 约定。
- [Session](../../../../docs/subsystems/session.zh.md)——append-only 事件权威、surface 派生与恢复语义。
- [Compaction](../../../../docs/subsystems/compaction.zh.md)——授权事件体驱逐的已提交 replacement 与 shadowing 语义。
- [Conversation](../../../../docs/subsystems/conversation.zh.md)——摘要视图必须遵守的连续事件窗口与节点组装假设。
- [Session persistence](../../../../packages/session/session-persistence/README.zh.md)——句柄所有权、持久屏障与范围读取接缝。
