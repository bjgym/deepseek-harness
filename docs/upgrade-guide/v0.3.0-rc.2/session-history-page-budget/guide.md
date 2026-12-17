---
kind: upgrade-guide
description: "Large Session history requests can now return fewer records because each page and follow opening applies the new `historyPageBytes` budget."
---

# Session history page byte budget

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-api-session-controller` now applies a soft `historyPageBytes` budget (4,194,304 bytes by default) to each Session history page and follow opening, including its metadata. Requests that would exceed the budget return fewer records and set `hasMore`; the cut can start at any record boundary and never splits an append-origin message source group. A replacement message's `sourceEventSeqs` lists the events it shadows, and those events are not one page group. A single over-budget record or append-origin source group still ships whole only while it stays within the separate hard `historyRecordBytes` ceiling ([hard record limit](../history-record-hard-limit/guide.md)); fixed follow metadata still ships whole. This affects callers that read Session history directly and assume a requested message window is returned in full.

## Migration

1. Treat `hasMore` as authoritative in history consumers and request older pages until it is false. Do not assume a page reaches its requested message or turn minimum.
2. If a deployment needs a larger first history window, raise `historyPageBytes` on the `session-controller` row in `$DSH_HOME/profiles/<profile>/cordis.patch.yml` while preserving the row's other configured fields.
3. Start the profile and open a large Session. Confirm history pages load progressively, older records remain reachable, and no payload is truncated.
