---
kind: upgrade-guide
description: "消息投影现在只接收当前 surface 节点、它们的投影消息与事件体。"
---

# 消息投影使用当前 surface 数据

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-session` 现在只在 `SessionMessageProjectionContext` 中暴露当前 surface 数据。`events` 数组与 `baseSeq` 字段已移除；`eventAt(seq)` 返回 `context.nodes` 中序列对应的已提交事件体，其他序列返回 `undefined`。`context.messages` 与 `foldSurface()` 返回的 `projectedMessages` 只保留当前 surface 节点的投影消息。replacement 事件会移除它覆盖的 surface 序列，这些序列的投影消息随之丢弃，`eventAt` 也无法再解析它们。此前 `events` 与 `baseSeq` 暴露完整的前置事件窗口，`messages`／`projectedMessages` 会在 Session 后续过程中保留被覆盖节点的条目。检查历史或已移除条目的插件自定义 `SessionMessageProjection` 实现与 `foldSurface()` 读取方会受影响；读取当前节点可通过 `nodes`、`messages` 与 `eventAt` 完成。

## 迁移

1. 在每个 `SessionMessageProjection.project()` 中，将 `context.events[seq - context.baseSeq]` 替换为 `context.eventAt(seq)`。只读取 `context.nodes` 中存在的序列，并将 `undefined` 视为「不是当前 surface 节点」。
2. 在独立读取器中，使用 `foldSurface(events, projections).nodes` 选择当前序列，并用折叠结果的 `projectedMessages` 调用 `deriveEventMessage()` 读取其消息。折叠结果不提供 `eventAt`。
3. 如果投影需要历史事实，请在注册的 Session projection state 中计算并读取该状态，而不是使用被移除的事件窗口。
4. 重新运行插件的消息投影与独立回放检查；确认不再引用 `context.events`、`context.baseSeq`，也不再读取 `context.messages`／`projectedMessages` 中被移除的条目。
