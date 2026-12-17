---
kind: upgrade-guide
description: "没有已保存 View 选择的 Session 现在默认显示概要 View，而不是原始 Chat 记录。"
---

# 默认会话视图

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-client-ui-chat` 注册由投影支撑的 Summary View，`@deepseek-ai/dsh-client-ui-conversation` 对所有没有已保存 View 选择的 Session 默认打开它；原始 Chat 记录仍可从 Chat 标签进入，已保存的选择仍然优先。`ui-conversation` 的 volatile Config 字段 `defaultView` 指定默认打开的 View（出厂为 `summary`）；需要继续默认打开 Chat 的 profile 可以将其设为 `chat`。

## 迁移

1. 若要继续默认打开原始 Chat 记录，请在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的 `ui-conversation` 行设置 `defaultView: chat`。
2. 启动该 profile 并打开一个没有已保存 View 选择的 Session。确认 Chat 标签被选中；已保存 View 选择的 Session 仍保留该选择。
