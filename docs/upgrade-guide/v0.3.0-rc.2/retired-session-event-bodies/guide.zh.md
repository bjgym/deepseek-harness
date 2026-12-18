---
kind: upgrade-guide
description: "压缩、修剪与有界的冷投影观察都可能让 Session 事件体不再常驻，因此同步历史读取器可能抛出 SESSION_EVENT_UNAVAILABLE。"
---

# 已退役的 Session 事件体可被释放

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-compaction-basic` 现在会在成功的表层替换或工具结果修剪后，并在替换事件持久化刷写完成后，如果 Session 数据支持存储支撑的释放，就释放已退役的事件体。受影响的活跃 Session 因此可以不再保留全部历史事件体；当前表层的事件体仍保持常驻。当请求范围包含已释放事件体时，`Session.eventAt()`、`Session.snapshotEvents()`、`Session.ownEvents()` 与 `SessionObservation.events` 会抛出 `SESSION_EVENT_UNAVAILABLE`。`Session.readEvents()` 则从存储提供同一已提交范围。冷准备的 `SessionObservation` 也会通过有限已存读取折叠其投影基线，并且只在事件图的估算大小不超过固定上限时保留事件体；超过上限时，即使没有压缩，`SessionObservation.events` 也会抛出 `SESSION_EVENT_UNAVAILABLE`，而 `observation.data.readEvents(fromSeq, toSeqExclusive)` 从存储提供显式范围。使用已弃用同步读取器扫描 Session 历史，或期望 `snapshotEvents()` 返回全部事件的插件代码会受影响。历史分页、fork、恢复与模型可见表层仍保持完整。

## 迁移

1. 将同步历史扫描替换为 `session.readEvents(fromSeq, toSeqExclusive)` 并等待结果；对冷观察使用 `observation.data.readEvents(fromSeq, toSeqExclusive)`。只对当前表层状态使用 `session.surface.nodes` 或 `session.deriveMessages()`。
2. 如果代码从历史派生一个会被重复读取的值，请注册 Session 投影并读取其状态，而不是每次请求都从事件重建。
3. 检查每个可能观察压缩后活跃 Session 或冷准备观察的 Session 读取器：`eventAt()`、`snapshotEvents()`、`ownEvents()` 与 `SessionObservation.events`。将 `SESSION_EVENT_UNAVAILABLE` 视为该范围不再常驻的明确信号，而不是空历史。
4. 在插件 Session 测试中使用一个能够释放已存储事件体的已压缩 Session。确认当前表层渲染、历史读取、fork 与恢复仍产生完整结果。
