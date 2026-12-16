# Agent Note：以字节为上限的 Session 历史与 Remote 流帧

Status: implemented

[English](2026-12-15-memory-bounded-session-history.md) | 中文

## 问题

长期运行的 Host 保留了活跃 Session 的完整日志，历史 follow opening 可能把一页序列化为数十 MB。观察到的事故中，两个轮次的 3,920 个事件约产生 59 MB 记录与 117 MB JSON。Gateway 在 1 MB outbox 检查之前就完整序列化每个下行项，因此八个等待写入的快照在待处理的 WebSocket 写入中钉住了约 255 MB。六个活跃日志加上这些帧达到了 V8 2.25 GB 的堆上限。消息与轮次数量限制了消息条数，却没有限制字节数。

## 决策

- `SessionController.historyPageBytes` 是一页历史或 follow opening 的软编码字节预算（默认 4 MiB）。Host 统计完整编码帧，包括 header、projections 与 assistant stream 基线，并在不拆分以 append 方式追加消息的 source 组的记录边界切分。replacement 消息的 `sourceEventSeqs` 列出它覆盖的范围；这些事件不是同一个连续页组，因此不会阻止切分。单条超出预算的记录或以 append 方式追加消息的 source 组，以及固定 follow 元数据，仍然整条发送。API 仍报告 `hasMore`；Client 保持渐进式分页加载。
- `TypertGatewayService.streamFrameBytes` 限制单个编码后的下行项帧（默认 16 MiB）；超过该项限制的项使其逻辑流以 `gateway/downlink-overflow` 失败，同时 socket 与其他流保持打开。Gateway 在请求或发送下一项源数据之前等待连接积压；outbox 不再只在序列化之后才进行限制。
- Host producer 负责自身值的上限。Gateway 上限是面向其他 producer 的通用兜底；历史规则仍由 SessionController 拥有。长期运行的 Session 日志仍在内存中保留完整事件序列；该存储迁移保持为独立工作。

## 考虑过的替代方案

**只限制消息条数。** 它无法限制工具结果或事件载荷；少于 50 条消息的一页仍可序列化为数十 MB。

**截断超大的消息或结果内容。** 这会丢失 Client 必须渲染且回放可能需要的持久历史，并违反 Session 不静默截断的约定。

**只增加 Gateway 帧上限。** producer 仍会在 Gateway 测量之前分配完整 JSON 字符串，因此数百 MB 的快照可能在达到上限前就让进程失败。上限是有界页之后最后的硬性限制，不能替代页预算。

**在 Gateway 内切分每个项。** 通用传输若不使用流式编码器和协议重组就无法拆分 JSON 值；Session 页已经在记录边界分页，因此 producer 的结果才是自然的边界。

## 影响

- 默认预算内的小页面保持原有的消息与轮次停止规则；超出预算的历史页与 follow opening 返回更少的记录，并依赖既有的 `hasMore`/`loadOlder`/`loadThrough` 行为。Host 在返回页面前测量编码后的事件大小，因此会按选中页面增加序列化工作。
- 单条大于预算的事件，或大于预算的固定 follow 元数据，仍可能超出软页预算；Gateway 帧上限是硬性限制。解决它们需要载荷引用或分块记录，由 Session 与工具层负责。
- Gateway 仅在连接容量可用后请求每个源项，在收紧背压的同时保持生产顺序。默认 16 MiB 帧上限可能拒绝此前可接受的大型自定义流项；升级指南列出了该配置字段。
- 专用基准（`session-open/large-event/first-history-encoded`）构建一个 25 轮、6,550 个事件、完整历史约 38.6 MB 的 Session；在 128 MB old-space 限制下，有界路径返回 12 条记录并编码出 3.09 MB 快照。既有的必需 session-open 预算仍然通过。
- 对八个大型已录制 Session 的首次 follow opening 实测：未修复构建总计发送 141.8 MB，最大单帧 43.3 MB；修复后总计 31.7 MB，最大单帧 4.19 MB，且分页读取的 9,990 事件 Session 无缺口地返回了全部事件。若把 replacement 消息的 `sourceEventSeqs` 列表当作 source 组，会在一个已录制 Session 上返回 51.6 MB 的页；回归测试固定了这一截断。
- 在同一个 mux 连接上并发八个 Session follow 流并暂停 Client 读取时，未修复构建在 768 MB 堆限制（同一已录制 Session 的八个 opening）与 1,024 MB 限制（八个不同已录制 Session）下都因 JavaScript 堆 OOM 中止；修复后的构建在相同限制下均完成。
- 窗口化存储读取以及取消活跃日志的完整常驻仍是后续架构工作；control 流基线和 Gateway 的其他 producer 不在本次字节预算范围内。
