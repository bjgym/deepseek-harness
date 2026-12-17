---
kind: upgrade-guide
description: "dsh-tool-skill now requires the sessionProjections service and awaits projection registration during activation."
---

# dsh-tool-skill requires `sessionProjections`

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-tool-skill` now injects `sessionProjections` and registers a host-only `skillCatalogPublished` Session projection during activation. The plugin previously compared the live catalog against the newest visible `skill-catalog` message by scanning Session history, without requiring the projection service. Custom compositions that mount the plugin without `@deepseek-ai/dsh-session-projection` can no longer activate it. The comparison now reads the visible catalog from current-surface messages and uses the projection for publication history, so it does not scan released history. Skill discovery, the `skill` tool schema, catalog text, and Session events are unchanged. The shipped profiles and applications already include the service.

## Migration

1. In every custom composition that mounts `@deepseek-ai/dsh-tool-skill`, add the Session Projection plugin: include `@deepseek-ai/dsh-session-projection` and a row named `@deepseek-ai/dsh-session-projection` before or alongside the tool-skill row. A composition that inherits the Base bundle already has this row.
2. If host code calls the exported `apply(ctx, config)` function directly instead of loading the plugin through Cordis, await its returned promise before using the `skill` tool or emitting `agent/pre-step`. Activation now waits for projection registration.
3. Start the composition and send one request. Confirm that `ctx.tools.get('skill')` exists and that the Session receives its initial or replacement catalog, with no unresolved `sessionProjections` injection.
