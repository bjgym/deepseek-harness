---
kind: upgrade-guide
description: "Compaction, pruning, and bounded cold projection observations can leave Session event bodies non-resident, so synchronous history readers can throw SESSION_EVENT_UNAVAILABLE."
---

# Retired Session event bodies can be released

English | [中文](guide.zh.md)

## Change

`@deepseek-ai/dsh-compaction-basic` now releases event bodies retired by a successful surface replacement or tool-result prune after the replacement is durably flushed, when the Session data supports storage-backed release. Affected active Sessions can therefore stop retaining every historical body; current surface bodies remain resident. `Session.eventAt()`, `Session.snapshotEvents()`, `Session.ownEvents()`, and `SessionObservation.events` throw `SESSION_EVENT_UNAVAILABLE` when a requested range contains a released body. `Session.readEvents()` serves the same committed range from storage. A cold prepared `SessionObservation` also folds its projection baseline through a bounded stored read and retains event bodies only while their estimated graph fits a fixed cap; when the cap is exceeded, `SessionObservation.events` throws `SESSION_EVENT_UNAVAILABLE` without compaction, and `observation.data.readEvents(fromSeq, toSeqExclusive)` serves explicit ranges from storage. Plugin code that scans Session history with the deprecated synchronous readers, or that expects `snapshotEvents()` to return every event, is affected. History pages, forks, restores, and the model-visible surface remain complete.

## Migration

1. Replace synchronous history scans with `session.readEvents(fromSeq, toSeqExclusive)` and await the result; for a cold observation, use `observation.data.readEvents(fromSeq, toSeqExclusive)`. Use `session.surface.nodes` or `session.deriveMessages()` only for current-surface state.
2. If code derives a value from history for repeated reads, register a Session projection and read its state instead of rebuilding from events on every request.
3. Check each Session reader that can observe a live Session after compaction or a cold prepared observation: `eventAt()`, `snapshotEvents()`, `ownEvents()`, and `SessionObservation.events`. Treat `SESSION_EVENT_UNAVAILABLE` as an explicit signal that the range is no longer resident, not as an empty history.
4. Run the plugin's Session tests against a compacted Session that can release stored bodies. Confirm that current-surface rendering, history reads, fork, and restore still produce complete results.
