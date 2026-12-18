# Agent Note: 大历史内存门禁

Status: implemented

[English](2026-12-16-large-history-memory-gates.md) | 中文

## 问题

Host 通过有界存储窗口以及按消息数和字节数限定的分页来读取历史；已提交的会话表面替换会在持久化后释放被替换掉的原始事件体。语义测试可能全部通过，但某条路径仍然物化完整事件图，或者仍让已释放的事件体留在内存里；现有的 `session-open` 用例覆盖冷打开和首次历史交付，不覆盖所有页的遍历或释放后的保留情况。较长的会话会在重连和导航时被打开、滚动，因此任一种回退都会恢复内存溢出故障。

## 决策

必需的基准测试流水线现在在 [session-open.bench.ts](../../../../benchmarks/session-open/session-open.bench.ts) 中运行分页遍历、表面释放和冷激活三组内存门禁及其对照。用例使用 [session-open.worker.ts](../../../../benchmarks/session-open/session-open.worker.ts) 中编译后的 worker、独立子进程和私有临时根目录；固定夹具在测量之前，由经过审阅的合成 released-v0 生成器通过现有的 Agent-resume 迁移提前生成。计时端点仍由[已归档的 Session-open 性能门禁](../../archived/testing/2026-09-04-session-open-performance-gate.md)负责；这些用例不增加实际耗时预算。

夹具使用现有 25 轮大事件工作负载，以及轮次数量为其四倍的 100 轮工作负载。25 轮输入包含 6,550 个 released 事件和 38,581,872 个逻辑字节；100 轮输入包含 26,200 个 released 事件和 154,328,799 个逻辑字节。每轮包含一条用户提示和一条助手回复，其中分别有 200 个文本增量和 50 个推理增量，每个增量附加 2,048 个填充字符。迁移到当前格式时增量记录会被合并，因此实测文件分别有 152 和 602 条记录。不使用录制的会话或用户材料。

`first-history` 与 `first-history-encoded` 在 `--max-old-space-size=128` 下打开 25 轮和 100 轮两个副本。冷投影观察通过有限读取窗口流式读取已存事件，验证每次 surface 转移，折叠每个活跃状态并安装 state cell，而不物化日志。它只在事件图的 JavaScript 估算大小不超过固定 26 MiB 上限时保留事件体，并在会超过上限时释放该数组。两个夹具都超过上限，因此纯交付、编码交付的保留堆分别保持在 3.0 MB 与 8.9 MB；25 轮到 100 轮的增长限制为 8 MB，每个保留堆限制为 16 MB。同一组两个用例也会在 `surface-release` 之后的 100 轮根目录上以相同堆上限运行。

`history-pages` 从冷存储文件沿生产 `HistoryController.events` 路径读取，使用 `maxMessages: 500`、`{ minMessages: 50, minTurns: 2 }` 的轮次窗口和 `beforeSeq`，一直读到页面报告没有更早事件。它在 `--max-old-space-size=128` 下运行。`history-complete` 为 100 轮副本打开完整的 `SessionQuery.observeSession`，读取所有事件并保留结果；这是旧的完整日志路径，必须在同一堆上限下失败。

`agent-resume-observed` 模拟冷 Web 式打开：它取得一个 `SessionQuery.observeSession` 租约，在 `AgentRegistry.resume` 激活会话期间一直持有该租约，随后释放。该观察使用流式投影基线；Agent 激活仍保留完整可写 Session 日志及其模型上下文，因此该用例使用 `--max-old-space-size=192`，而不是 128 MB 的分页遍历上限。100 轮夹具在 128 MB 和 160 MB 下以致命堆错误失败；`agent-resume` 与 `agent-resume-observed` 都在 192 MB 下完成。

`compacted-all-history-pages` 先在复制出的 100 轮根目录上运行 `surface-release`，让替换消息持久化并释放已退休事件体，然后在该压缩后的根目录上以 `--max-old-space-size=128` 运行 `history-pages`。包含替换消息或 `sourceEventSeqs` 引用的页面需要完整 surface 证明。`validateStoredHistorySurface` 先用不含消息内容的 surface 外壳与请求头校验；当前缀包含已注册的消息投影事件时，再以完整 surface 事件体重启；`session-store` 单测覆盖替换、工具结果重写、系统头保护和投影重启。在紧凑校验路径之前，该分页遍历在 128 MB 和 160 MB 下失败、在 192 MB 下通过，因为校验器保留了替换前的 surface 消息体。

`surface-release` 以写模式打开 25 轮和 100 轮副本，恢复并宣布该会话，在表面节点 0 存在 `system/message` 时保留它，用一条用户消息替换剩余表面，等待会话刷新，并用确切的已退休表面序列调用 `releaseRetiredEvents`。`surface-retain` 执行同样的替换和刷新，但跳过释放。保留对照用来表明被释放的事件体在跳过释放时仍会存活。

提供方与压缩上限由单独的快速测试覆盖，而不是内存基准：`llm-deepseek` 与 `llm-pi-ai` 在派发前以 `REQUEST_TOO_LARGE` 拒绝超限序列化请求体且不记录 HTTP 请求，并通过解析后的模型元数据暴露 `maxRequestBytes`；`compaction-basic` 在同一个事务内收缩超限摘要范围并只提交一次，在不存在更小平衡前缀时保留结构化错误且不写摘要，并覆盖同路由溢出、显式摘要目标与手动压缩对摘要路由上下文的预检；`llm-retry` 证明 always-mode 路由在没有下游进展时不会重试 `REQUEST_TOO_LARGE`。`session-controller` 测试覆盖硬上限 `historyRecordBytes` 的精确记录边界、页面与 follow opening 对超限记录的拒绝，以及各记录单独可容纳但 append-origin source 组超限时的拒绝。这些测试仍不覆盖在读后上限检查之前被物化的崩溃规模记录；它们也没有新增仅摘要的冷打开路径。

### 测量

| 项 | 内容 |
|---|---|
| 工作负载 | 固定的 25 轮和 100 轮合成会话。每个样本把预先准备好的当前格式 zstd JSONL 文件复制到自己的临时根目录。 |
| 入口路径 | 在纯 Node 下运行的编译后 Host worker。父进程在测量区间之外通过现有 Agent-resume worker 准备当前格式副本。`history-pages` 使用生产 `HistoryController.events` 路径，包括在已经由 `surface-release` 压缩过的根目录上；`history-complete` 使用 Session Query 加完整事件读取；`agent-resume-observed` 在 Agent 恢复激活会话期间持有 Session Query 的 observation；释放用例使用 Session Store 的恢复、进入、宣布、刷新和 `releaseRetiredEvents`。 |
| 计时 | 这些内存门禁没有实际耗时预算。worker 记录的实际耗时毫秒数只作背景信息。 |
| 内存 | `history-pages` 要求 128 MB 老生代上限下，从 25 轮到 100 轮遍历的保留堆增长不超过 8 MB；表面替换后的同一遍历也必须在 128 MB 上限下完成。`history-complete` 必须在该上限下失败。`first-history` 与 `first-history-encoded` 必须在 128 MB 下完成，保留堆增长不超过 8 MB 且保留堆不超过 16 MB；它们的压缩版本也必须在 128 MB 下完成。`agent-resume` 与 `agent-resume-observed` 必须在 192 MB 老生代上限下完成 100 轮冷激活。`surface-release` 要求普通堆下从 25 轮到 100 轮释放的保留堆增长不超过 8 MB，且 100 轮保留对照必须多保留至少 64 MB 堆。保留堆是整个场景前后的 GC 后堆增量；大尺寸的分页遍历、释放、首次历史、压缩后首次历史与冷激活用例还通过 `recordPeakMemory` 报告整个进程的峰值 RSS。 |
| 完成检查 | 分页遍历返回不止一页，且较大夹具返回更多记录；压缩后的分页遍历返回替换后的全部已存事件。释放在用例中报告 `released: true`，保留对照报告 `released: false`。完整历史子进程以带致命堆错误信息的非零状态退出，且不超时。冷激活 worker 报告 602 个事件；首次历史与压缩后首次历史 worker 报告记录数与编码字节数。 |
| 排除项 | 浏览器和 Client 渲染内存、进程内 Connection 载体、网络和模型延迟、实际性能判断、SQLite，以及不在所测 JSONL 当前格式路径内的 seeded 或非 Zstandard 会话。 |

## 校准

新的上限是固定的源码常量，不随 CPU 速度缩放。受限分页遍历与冷投影首次历史用例使用 128 MB 老生代；输入增长四倍时，保留堆增长最多允许 8 MB，每个保留堆限制为 16 MB，而保留对照相比释放必须至少节省 64 MB。探索性运行中，25 轮的完整事件图在 80 MB 老生代上限下仍然放得下，因此对照使用 100 轮。冷激活使用 192 MB，这是把流式投影观察与保留的可写 Agent Session 一起放下时测得的最小老生代上限。

在 Apple M4（Virtual）、macOS 15.7.7 和 Node 26.15.0 上的参考样本：

| 用例 | 参考测量 |
|---|---|
| `history-pages`，25 轮 | 13 页，152 条记录，1.46 秒，保留堆 -0.6 MB，峰值 RSS 405.1 MB |
| `history-pages`，100 轮 | 50 页，602 条记录，20.33 秒，保留堆 -0.6 MB，峰值 RSS 903.5 MB |
| `history-complete`，100 轮 | 没有报告；子进程信号 SIGABRT；致命信息 `Reached heap limit Allocation failed - JavaScript heap out of memory` |
| `surface-release`，25 轮 | 已释放；保留堆 1.0 MB；峰值 RSS 249.1 MB |
| `surface-release`，100 轮 | 已释放；保留堆 1.1 MB；峰值 RSS 660.8 MB |
| `surface-retain`，100 轮 | 未释放；保留堆 149.0 MB；峰值 RSS 653.6 MB |
| `first-history`，25 轮，128 MB | 13 条记录；0.18 秒；保留堆 3.0 MB；峰值 RSS 373.1 MB |
| `first-history`，100 轮，128 MB | 13 条记录；0.50 秒；保留堆 3.0 MB；峰值 RSS 578.8 MB |
| `first-history-encoded`，25 轮，128 MB | 13 条记录、3,091,231 个编码字节；0.17 秒；保留堆 8.9 MB；峰值 RSS 347.1 MB |
| `first-history-encoded`，100 轮，128 MB | 13 条记录、3,104,676 个编码字节；0.50 秒；保留堆 8.9 MB；峰值 RSS 595.6 MB |
| `first-history-compacted`，100 轮，128 MB | 15 条记录；1.17 秒；保留堆 2.8 MB；峰值 RSS 606 MB |
| `agent-resume`，100 轮，192 MB | 602 个事件；0.16 秒；保留堆 147.1 MB；峰值 RSS 571.3 MB |
| `agent-resume-observed`，100 轮，192 MB | 602 个事件；0.33 秒；保留堆 147.7 MB；峰值 RSS 667.5 MB。探索性上限：128 MB 和 160 MB 以致命堆错误失败；192 MB 通过。 |
| `compacted-all-history-pages`，100 轮，128 MB | 50 页，604 条记录；保留堆 -0.5 MB；峰值 RSS 711.7 MB。紧凑校验之前：128 MB 和 160 MB 以致命堆错误失败，192 MB 通过。 |

这些是本地参考测量，不是宿主 CI 测量。负控依赖 Node 在 128 MB 下的老生代行为；如果夹具或运行时发生变化，使完整事件图能够放下，对照会失败，这时必须重新校准夹具，而不是放松通过路径。

## 备选方案

- **只扩展现有的首次历史受限堆用例。** 它检查第一次交付的快照，不检查遍历所有页或在释放后保留存活会话。旧页读取或驱逐逻辑的回退会通过该用例。
- **用峰值 RSS 作为保留内存门禁。** 峰值 RSS 包含共享库、父进程基线和原生分配，无法说明被释放的消息体是否仍可从会话到达。因此分页门禁使用受限老生代进程加 GC 后保留堆增量，峰值 RSS 作为单独的整个进程测量保留。
- **继续用 25 轮夹具降低堆上限。** 25 轮完整事件图在 80 MB 老生代下仍然放得下。100 轮夹具使完整事件图超过固定的 128 MB 上限，而单页读取扫描的存储窗口仍然很小。
- **使用包内 `.perf.ts` 诊断。** 诊断能说明问题，但不会加入必需的流水线，也不能阻止回退。基准测试目录已经拥有合成会话夹具、编译后 worker、私有根目录和受限堆运行器。
- **在每个被测 worker 内生成夹具。** 迁移和当前格式准备会被计入内存端点，并与被测读取共享受限堆。父进程只准备一次源，并在子进程启动前复制它。
- **用 128 MB 投影基线上限来约束冷激活。** 拒绝：流式投影打开能在 128 MB 下放下，但 Agent 激活仍保留完整可写 Session 日志及其模型上下文，在该夹具上低于 192 MB 会失败。激活门禁保持在 192 MB；首次历史与压缩后首次历史使用 128 MB。
- **对包含替换或来源引用的页面跳过完整 surface 校验。** 拒绝：持久化存储不可信，跨事件 surface 证明是页面正确性的一部分。校验器保留证明，但在投影事件需要载荷之前只保留元数据。

## 后果

必需的流水线现在除了冷打开和首次历史，还会检查历史分页和表面释放。在参考机器上，新的内存测试连同 25 轮和 100 轮源的迁移共约 26 秒；100 轮 worker 在分页读取时还会提高峰值 RSS。内存受限的流水线必须在通常的 4 GiB 和 8 GiB 上限内容纳这些样本。

门禁覆盖 Host 的 JSONL 当前格式、未 seeded 的会话路径，也包括表面替换必须保留的系统提示。它们不覆盖浏览器内存、进程内 Connection 载体、SQLite，或没有释放能力的存储后端。保留堆测量包含基准 worker 中已挂载的 Host 投影状态，因此随历史增长的状态也计入同一上限。流式投影观察只在事件图的估算大小不超过其上限时保留事件体，并在会超过上限时释放它们；存储日志包含已注册的消息投影事件时，观察回退到完整读取，因此仍会付出完整 surface 内存。冷激活仍保留完整可写 Agent Session 日志及其模型上下文，因此激活门禁为 192 MB，而首次历史、分页遍历（包括压缩后的根目录）与释放后的保留在 128 MB 下运行。超过硬上限 `historyRecordBytes` 的所选记录或 append-origin source 组会以 `session/history-record-too-large` 失败而不是整体发送，但检查发生在所选页面读取之后；因此崩溃规模的记录仍可能先被 Host 物化再拒绝，门禁没有施加读取前上限、引用或分块投递。

通过的分页遍历表明，完整事件图无法放下的堆上限下所有页仍然可以交付。完整历史对照预期失败；如果未来某次更改让它通过，那是夹具校准的信号，而不是放松分页遍历上限的理由。服务、fork、回放和投影测试仍然是功能正确性的依据；基准只检查完成情况、页和记录数量、释放结果以及保留内存。
