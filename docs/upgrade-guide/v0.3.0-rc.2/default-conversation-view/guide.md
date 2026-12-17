---
kind: upgrade-guide
description: "Opening a Session without a stored View selection now shows the Summary View instead of the raw Chat transcript."
---

# Default conversation view

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-client-ui-chat` registers the projection-backed Summary View, and `@deepseek-ai/dsh-client-ui-conversation` opens it for every Session without a stored View selection; the raw Chat transcript remains available from the Chat tab, and a stored selection still wins. The volatile `ui-conversation` Config field `defaultView` names the View opened by default (`summary` shipped); profiles that must keep opening Chat can set it to `chat`.

## Migration

1. To keep opening the raw Chat transcript by default, set `defaultView: chat` on the `ui-conversation` row in `$DSH_HOME/profiles/<profile>/cordis.patch.yml`.
2. Start the profile and open a Session with no stored View selection. Confirm the Chat tab is selected; Sessions where a View was stored keep that selection.
