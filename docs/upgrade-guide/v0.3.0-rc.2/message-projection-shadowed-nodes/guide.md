---
kind: upgrade-guide
description: "Message projections now receive only current surface nodes, their projected messages, and their event bodies."
---

# Message projections use current surface data

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-session` now exposes only current surface data in `SessionMessageProjectionContext`. The `events` array and `baseSeq` field are removed; `eventAt(seq)` returns the committed event body for a sequence in `context.nodes` and `undefined` otherwise. `context.messages` and the `projectedMessages` returned by `foldSurface()` retain only projected messages for current surface nodes. A replacement event removes its shadowed surface sequences, their projected messages are discarded, and `eventAt` no longer resolves them. Previously `events` and `baseSeq` exposed the complete preceding event window, and `messages`/`projectedMessages` retained entries for shadowed nodes through the rest of the Session. Plugin-defined `SessionMessageProjection` implementations and custom `foldSurface()` readers that inspect history or removed entries are affected; current-node reads are supported through `nodes`, `messages`, and `eventAt`.

## Migration

1. In each `SessionMessageProjection.project()`, replace `context.events[seq - context.baseSeq]` with `context.eventAt(seq)`. Read only sequences present in `context.nodes`, and treat `undefined` as "not a current surface node".
2. In detached readers, use `foldSurface(events, projections).nodes` to select current sequences and `deriveEventMessage()` with the fold's `projectedMessages` to read their messages. The fold result does not provide `eventAt`.
3. If a projection needs historical facts, compute them in a registered Session projection state and read that state instead of the removed event window.
4. Re-run the plugin's message-projection and detached-replay checks; confirm they no longer reference `context.events`, `context.baseSeq`, or removed entries in `context.messages`/`projectedMessages`.
