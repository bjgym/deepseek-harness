---
kind: upgrade-guide
description: "Remote stream items above 16 MiB now fail their logical stream, and large history pages return fewer records under the new byte budgets."
---

# Remote stream and history byte limits

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-api-gateway` now limits one encoded downlink item frame to `streamFrameBytes` (16,777,216 bytes by default). A larger item fails its logical stream with `gateway/downlink-overflow`; the WebSocket and other streams stay open. Previously the Gateway sent any size. `@deepseek-ai/dsh-api-session-controller` now also applies a soft `historyPageBytes` (4,194,304 bytes by default) budget to a history page or follow opening, including its metadata. Large windows return fewer records with `hasMore` set; the cut may start at any record boundary and never splits an append-origin message source group, while a single over-budget record or fixed follow metadata ships whole. A replacement message's `sourceEventSeqs` lists the events it shadows, which are not one page group. This affects custom Remote stream producers and callers that read Session history directly.

## Migration

1. For a custom stream producer that yields items above 16 MiB, split the value into smaller items, or raise `streamFrameBytes` on the `typert-gateway` row in `$DSH_HOME/profiles/<profile>/cordis.patch.yml` while preserving that row's other configured fields.
2. History consumers must treat `hasMore` as authoritative and request older pages; do not assume a page reaches the message minimum. If a deployment needs larger history frames, raise `historyPageBytes` on the `session-controller` row while keeping it below the Gateway frame ceiling. A history record whose own encoded frame exceeds `streamFrameBytes` fails its stream with `gateway/downlink-overflow`; raise the Gateway ceiling or stop storing that payload inline.
3. Start the profile and open a large Session. Confirm pages load progressively and that no stream fails with `gateway/downlink-overflow`.
