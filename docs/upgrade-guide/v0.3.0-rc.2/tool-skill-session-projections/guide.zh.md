---
kind: upgrade-guide
description: "dsh-tool-skill 现在需要 sessionProjections 服务，并在激活期间等待投影注册。"
---

# dsh-tool-skill 需要 `sessionProjections`

[English](guide.md) | 中文

## 变更

`@deepseek-ai/dsh-tool-skill` 现在注入 `sessionProjections`，并在激活期间注册仅供 host 使用的 `skillCatalogPublished` Session 投影。该插件此前通过扫描 Session 历史比较当前目录与最新可见的 `skill-catalog` 消息，不要求投影服务。挂载该插件但未提供 `@deepseek-ai/dsh-session-projection` 的自定义组合将无法再激活它。现在比较会从当前表层消息读取可见目录，并使用投影判断此前是否发布过目录，因此不会扫描已释放的历史。skill 发现、`skill` 工具 schema、目录文本与 Session 事件均未改变。随附的 profile 与应用已包含该服务。

## 迁移

1. 在每个挂载 `@deepseek-ai/dsh-tool-skill` 的自定义组合中，加入 Session Projection 插件：包含 `@deepseek-ai/dsh-session-projection`，并在 tool-skill 行之前或旁边添加一个名称为 `@deepseek-ai/dsh-session-projection` 的行。继承 Base bundle 的组合已包含该行。
2. 如果 host 代码直接调用导出的 `apply(ctx, config)` 函数，而不是通过 Cordis 加载插件，请在查询 `skill` 工具或发出 `agent/pre-step` 之前等待其返回的 promise。现在激活会等待投影注册。
3. 启动该组合并发送一次请求。确认 `ctx.tools.get('skill')` 存在，且 Session 收到初始或替换目录，同时没有未解析的 `sessionProjections` 注入。
