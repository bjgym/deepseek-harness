---
kind: upgrade-guide
description: "超过 16 MiB 的 Remote 流项现在会使其逻辑流失败，较大的历史页会在新字节预算下返回更少的记录。"
---

# Remote 流与历史字节上限

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-api-gateway` 现在将单个编码后的下行项帧限制为 `streamFrameBytes`（默认 16,777,216 字节）。更大的项会使其逻辑流以 `gateway/downlink-overflow` 失败；WebSocket 和其他流保持打开。此前 Gateway 不限制大小。`@deepseek-ai/dsh-api-session-controller` 还会对历史页或 follow opening 连同元数据应用 `historyPageBytes`（默认 4,194,304 字节）软预算。较大的窗口会返回更少的记录并置 `hasMore`；切点可位于任意记录边界，且不会拆分以 append 方式追加消息的 source 组；单条超出预算的记录或 follow 固定元数据仍整条返回。replacement 消息的 `sourceEventSeqs` 列出它覆盖的事件，这些事件不与其组成同一页组。这会影响自定义 Remote 流 producer 以及直接读取 Session 历史的调用方。

## 迁移

1. 自定义流 producer 若产出超过 16 MiB 的项，请将值拆分为更小的项，或在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `typert-gateway` 行调高 `streamFrameBytes`，同时保留该行其他已配置字段。
2. 历史调用方必须以 `hasMore` 为准并请求更早的页面，不要假定单页达到消息下限。若部署需要更大的历史帧，可在 `session-controller` 行调高 `historyPageBytes`，并保持其低于 Gateway 帧上限。单条历史记录的编码帧超出 `streamFrameBytes` 时，其流会以 `gateway/downlink-overflow` 失败；请调高 Gateway 上限或停止将此类载荷内联存储。
3. 启动该 profile 并打开一个较大的 Session，确认页面可逐步加载，且没有流因 `gateway/downlink-overflow` 失败。
