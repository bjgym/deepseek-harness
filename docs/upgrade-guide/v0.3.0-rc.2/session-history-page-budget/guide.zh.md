---
kind: upgrade-guide
description: "较大的 Session 历史请求现在可能返回更少的记录，因为每个页面和 follow opening 都应用新的 `historyPageBytes` 预算。"
---

# Session 历史页字节预算

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-api-session-controller` 现在对每个 Session 历史页和 follow opening 连同其元数据应用 `historyPageBytes` 软预算（默认 4,194,304 字节）。超出预算的请求会返回更少的记录并设置 `hasMore`；切点可以位于任意记录边界，且不会拆分以 append 方式追加消息的 source 组。replacement 消息的 `sourceEventSeqs` 列出它覆盖的事件，这些事件不属于同一页组。单条超出预算的记录或以 append 方式追加消息的 source 组仅在仍处于单独的硬上限 `historyRecordBytes` 内时才整条返回（[记录硬上限](../history-record-hard-limit/guide.zh.md)）；固定 follow 元数据仍整条返回。这会影响直接读取 Session 历史、并假定请求消息窗口会完整返回的调用方。

## 迁移

1. 在历史调用方中以 `hasMore` 为准，并在其为 true 时继续请求更早的页面。不要假定单页达到其请求的消息或轮次下限。
2. 若部署需要更大的首个历史窗口，请在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `session-controller` 行调高 `historyPageBytes`，同时保留该行其他已配置字段。
3. 启动该 profile 并打开一个较大的 Session。确认历史页逐步加载、更早的记录仍可访问，且没有载荷被截断。
