---
kind: upgrade-guide
description: "超过 32 MiB 的历史记录或 append-origin source 组现在以 session/history-record-too-large 失败，而不是整条返回。"
---

# Session 历史记录硬上限

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-api-session-controller` 现在对单条历史记录或 append-origin source 组强制 `historyRecordBytes`（默认 33,554,432 字节）。历史页或 Follow opening 选中超过该上限的记录或 source 组时，以结构化错误 `session/history-record-too-large` 失败；错误详情包含 Session、上限以及 `kind: 'record' | 'source-group'`。它不会返回被截断或缩短的记录，持久 Session 日志保持完整。该检查在所选页面读取之后执行，因此 Host 读取器仍可能在拒绝前物化该记录。读取包含超过 32 MiB 的单条记录或 append-origin source 组的 Session 历史的调用方会受影响。

## 迁移

1. 若部署必须通过 Web 历史读取此类 Session，请在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `session-controller` 行把 `historyRecordBytes` 提高到所需读取的最大编码记录或 append-origin source 组之上，同时保留该行其他已配置字段。例如设置 `historyRecordBytes: 67108864` 以获得 64 MiB 上限。
2. 若该记录无法装入 Host 可用内存，请在 Web 历史之外读取 Session 日志，或在读取前减小产生它的工具或消息载荷。
3. 重新打开受影响的 Session，确认 History 页与 Follow opening 正常加载且不再出现 `session/history-record-too-large`。
