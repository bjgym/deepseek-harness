---
kind: upgrade-guide
description: "History records or append-origin source groups over 32 MiB now fail with session/history-record-too-large instead of shipping whole."
---

# Session history record hard limit

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-api-session-controller` now enforces `historyRecordBytes` (33,554,432 bytes by default) for one history record or append-origin source group. A history page or Follow opening that selects a record or source group above the ceiling fails with the structured error `session/history-record-too-large`; its details name the Session, the ceiling, and `kind: 'record' | 'source-group'`. It does not return a truncated or shortened record, and the durable Session log stays complete. The check runs after the selected page is read, so the Host reader may still materialize the record before rejection. Callers that read history of Sessions containing a single record or append-origin source group larger than 32 MiB are affected.

## Migration

1. If the deployment must serve such a Session through Web history, raise `historyRecordBytes` on the `session-controller` row in `$DSH_HOME/profiles/<profile>/cordis.patch.yml` above the largest encoded record or append-origin source group it must read, preserving the row's other configured fields. For example, set `historyRecordBytes: 67108864` for a 64 MiB ceiling.
2. If the record cannot fit the memory available to the Host, open the Session log outside Web history or reduce the producing tool or message payload before reading it.
3. Reopen the affected Session and confirm the History page and Follow opening load without `session/history-record-too-large`.
