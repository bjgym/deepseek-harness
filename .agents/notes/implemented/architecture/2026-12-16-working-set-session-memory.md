# Agent Note: Working-set Session memory for durable history

Status: implemented

English | [中文](2026-12-16-working-set-session-memory.zh.md)

## Problem

A long-lived Host retained every active Session's complete event log and made extra full copies when history or Follow read it. `ReadonlyArraySessionData` owned every event body; `Session` kept another full event array for surface derivation; `snapshotEvents()` retained complete snapshots; a cold [SessionObservation](../../../../packages/session-query/session-query/src/observation.ts) opened the complete stored log before `history()` cut a page. JSONL range reads decoded the whole artifact, SQLite read opens could warm a whole cold archive, and missing projection checkpoint rows folded the complete log. The page byte budget from [the prior mitigation](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.md) limited one encoded response, and Gateway backlog backpressure limited queued frames, but neither removed the full-log read or continued retention.

The failure was memory proportional to complete Session history rather than to current work. A Gateway frame ceiling was rejected as a remedy because it is checked after JSON allocation and turns a large but valid record into a Session that cannot open.

## Decision

The append-only persisted Session log remains the complete authority. Host memory is a working set: the current model request, the current surface, active Turns and Steps, claimed inbox and pending tool work, current compaction input, projections required by active views, and active reads. Eviction releases memory bodies, never durable events.

### Storage-backed Session data and release

`ReadonlySessionData` exposes asynchronous `readEvents()` range reads, `persistedEventCount`, and `allEventsResident`; `SessionData` adds the optional `eventLog()` hook and `releaseEvents(seqs)` capability. A provider whose storage exposes a bounded read window serves released bodies from storage; data without that capability remains fully resident instead of silently losing access. [Persisted Session data](../../../../packages/session/session-data-persisted/src/data.ts) implements storage-backed reads and release over a [SessionPersistence](../../../../packages/session/session-persistence/src/index.ts) read window.

A Session constructed over array data shares its live backing array through `eventLog()` instead of retaining a second complete event array. `Session` keeps its cursor and surface derivation; synchronous `eventAt()` and `snapshotEvents()` throw `SESSION_EVENT_UNAVAILABLE` for a released body, while `readEvents()` serves it from storage. A compaction replacement or tool-result prune releases its exact original sequences only after the replacement is committed and durable and the current surface no longer references them. `Session.releaseRetiredEvents(seqs)` refuses current or out-of-range positions, releases nothing for a Session with its own replay copy or data without a storage-backed release capability, and drops derived message caches after a successful release. `compaction-basic` and the tool-result pruner are the production release paths. Historical pages, fork prefixes built from `readEvents()`, and new-process restores return every event, and the derived LLM surface, request header, request context, and tool history match a fresh restore.

A state cell that needs a released body cannot fold the resident window. `SessionDataService` reports `SESSION_STATE_HISTORY_UNAVAILABLE` for that key instead of returning a partial state; projection checkpoints seed cells when a read opens, and registered projections keep advancing incrementally for resident and newly appended events.

### Bounded stored history reads

`SessionPersistence.openReadWindow` returns a window pinned to one header, inherited cut, and stored event count, or `undefined` when the backend cannot serve it. Opening takes no write ownership and does not materialize the complete log; later representation changes reject reads with `SessionReadWindowUnavailableError`. The JSONL provider serves current-format, unseeded, Zstandard-encoded logs, including the durable prefix of an active writer, and falls back for torn tails and historical generations. SQLite serves inline rows without read-open warming and declines archived rows.

Human history pages go through `HistoryController.events`. An ordinary cold Session first tries a pinned stored window; bounded backward reads honor the existing message, Turn, source-group, and encoded-byte cut rules and read across chunk boundaries to close a source group. Records that need cross-event surface or projection validation use `validateStoredHistorySurface` over the pinned prefix. Unavailable windows, validation failures, live Sessions, and unsupported artifacts fall back to the complete observation path; they never produce a shortened page. Follow openings acquire an exact observation; for a current unseeded log with a bounded read window, the observation folds every live state and the surface while streaming through that window without materializing the log, and retains event bodies only while their estimated graph fits a fixed cap. A registered message-projection event restarts the surface pass with full surface bodies from the same bounded window; unavailable windows, states registered while the fold is running, and states registered after a cached streaming baseline fall back to a complete read. A streaming observation owns its read window: context disposal, eviction, replacement, late-state restream, or an uncached lease end closes it; pinned entries keep it open until their last lease releases, and a stream discarded by a live attach or abort closes immediately. A baseline that completes after its owning context disposes is not cached; the returned lease closes its window when released. Follow then cuts its opening records through a pinned range window over that observation. `HistoryController` applies `historyPageBytes` as a soft budget: fixed follow fields are never split, and a single record or append-origin source group that exceeds the budget ships whole.

### Soft memory pressure

`@deepseek-ai/dsh-memory-pressure` samples `process.memoryUsage().heapUsed` against the V8 heap limit and emits `memory-pressure/transition` with hysteresis (`softHeapRatio` 0.8, `resumeHeapRatio` 0.7 by default). A Host runtime without Node heap APIs, such as the WebWorker preview, activates with the zeroed `normal` snapshot and starts no timer. The base bundle mounts the service; its consumers own the response:

- The [Gateway](../../../../packages/api/gateway/src/pressure.ts) stream server binds a pressure gate to accepted stream connections. Source production pauses while pressure is `soft` and resumes on `normal`; accepted connections, their listeners, and the current transform stay intact.
- The [`SessionQuery` observation cache](../../../../packages/session-query/session-query/README.md#observation-cache) evicts every unpinned prepared observation when pressure is `soft`, skips caching new observations while pressure persists, and reloads an evicted Session on demand. Its LRU capacity still bounds normal operation.
- Compaction-retired bodies are released only through the committed, durable path above; a pressure transition does not release bodies directly.

`historyPageBytes` is a soft page budget: fixed follow fields are never split, and a single record or append-origin source group that exceeds the budget ships whole. No record-size ceiling or pre-read rejection exists, so a crash-scale record can be materialized whole by the Host reader.

### Provider request failures and compaction

Model requests are not pre-measured or refused by byte size; the adapters forward them to the provider, not through a Gateway frame ceiling. `REQUEST_TOO_LARGE` remains an adapter or provider failure code. The code is not a default retry choice, and `dsh-llm-retry` does not apply its always-mode fallback retry to it; only downstream recovery that records durable progress, such as compaction, may retry.

Compaction owns the summary request it sends. Automatic pressure, model-switch pressure, provider-confirmed overflow, and manual compaction preflight range selection against the resolved context window of the route that receives the summary, reserving output tokens, header overhead, and a 1,024-token margin and leaving roughly 90% of the input window; compared routing reuses metadata already resolved for the measured route, while a previous or configured summary route resolves its own metadata. Missing capacity or failure to resolve metadata skips preflight, and direct `compactRegion` callers remain caller-priced. For any summary failure shaped as `REQUEST_TOO_LARGE` or `CONTEXT_WINDOW_EXCEEDED`, the compaction transaction shrinks the selected range toward its start while preserving a balanced end boundary, bounded to six local attempts, and reuses the same transaction and durable markers. Such a failure may come from an adapter or provider and shrinks the next attempt. If no smaller balanced prefix fits, the structured limit error is preserved and no checkpoint is written; Session history is never silently trimmed.

### Incomplete Assistant output

Provider failure, cancellation, and process restart are treated as distinct outcomes, and incomplete output never enters model history. A provider failure writes its raw stream to `assistant/attempt` without an Assistant message; cancellation writes an interrupted display message when output exists; a crash ends the Turn with `interrupted`. Chat and Trajectory reset the visible draft when a retry starts and render retry rows or interrupted rows that expose the failure code versus interruption; Chat's retry row also exposes mid-stream failure causes. There is no automatic continuation after a crash or provider failure and no splicing of discarded partial text into a later attempt: retrying or continuing is user-initiated. Raw failed-attempt output remains durable outside the model transcript, but rendering a retained partial attempt after retry is not implemented. This is a product decision outside the memory fix.

### Chat default and in-Trajectory summary

[`@deepseek-ai/dsh-client-ui-chat`](../../../../packages/client/ui-chat/README.md) registers Chat as a Conversation View and contributes a projection-backed Summary list to the `conversation.trajectory.summary` seat declared by [`@deepseek-ai/dsh-client-ui-trajectory`](../../../../packages/client/ui-trajectory/README.md). Chat remains the detailed transcript and opens by default; it pages backward through the Session Controller window to an unloaded Turn and renders reasoning, tool calls, and results only when the user enters Chat. The Summary list reads the Host `turnOutline` projection, lists Turns newest first with prompt and reply previews, and each row opens Chat at that Turn through the `turn` focus kind. Summary contributes no Conversation target builder and renders no reasoning or tool details; while inherited history is folded, it uses loaded Chat Turns instead of the whole-log outline.

[`@deepseek-ai/dsh-client-ui-conversation`](../../../../packages/client/ui-conversation/README.md) resolves the active View as the persisted selection, the registered View marked `fallback` by the volatile `ui-conversation.defaultView` Config field, then Chat; `defaultView` ships as `chat`. Chat and Trajectory remain coexisting Views, Summary is available inside Trajectory rather than as a top-level Conversation View, and the coding view still withholds Trajectory and code diffs. While both Chat and Trajectory are registered, an engaged Session shows the view row; the header's compact single-View mode applies only to a deployment with one View.

## Verification

The [large-history memory gates](../../implemented/testing/2026-12-16-large-history-memory-gates.md) extend `benchmarks/session-open` with constrained-heap page walking, surface-release retention, a retain control, and a complete-log negative control. The `session-open` benchmark runs the 25-turn and 100-turn fixed fixtures under a 128 MB old-space limit. Its page walk reports 50 pages and 602 records for the 100-turn fixture with retained heap flat within 8 MB; the release case reports `released: true` with the 100-turn retain control keeping at least 64 MB more heap; the complete-log control exits non-zero with a fatal heap message. The existing constrained phase, first-history, and Agent-resume cases remain in the same benchmark.

The [conversation-summary browser scenario](../../../../apps/web/tests/summary-conversation-view.e2e.ts) and [long-history summary scenario](../../../../apps/web/tests/summary-long-history.e2e.ts) cover Chat opening by default, no top-level Summary tab, the Summary list inside Trajectory, newest-first Turn rows, no rendered Chat transcript while Summary is open, opening Chat at the chosen Turn, and retaining that selection after reload. `ui-conversation` view-selection tests cover persisted, configured-default, fallback, and pinned Views. Host tests cover stored-window reads, compaction release, read-after-close, restore/fork equivalence, pressure transitions, Gateway pausing, and observation-cache eviction. The affected `ui-conversation`, `ui-chat`, and `ui-trajectory` package suites pass (140 files, 2,451 tests). The conversation, summary-long-history, large-record-histories, changed-files-turn, steering, auto-review-denial, navigation-panes, conversation-view-tabs, markdown-images, and preview-boot Web scenarios pass; the five directly affected scenarios were rerun after the final edits (18 tests). The full Web snapshot suite was not rerun for this view adjustment.

Compaction and retry coverage still exercises provider-reported request- and context-limit failures: `compaction-basic` shrinks summary ranges within one transaction, preserves the structured error when no smaller balanced prefix fits, preflights same-route overflow, configured summary targets, and manual compaction against the summary route context, and `llm-retry` confirms always mode does not retry `REQUEST_TOO_LARGE` without durable downstream progress. There are no request-budget regressions because the adapters no longer refuse a request by serialized body size.

The Session Controller journal suite covers the soft `historyPageBytes` budget and verifies that a record larger than the page budget still ships whole. No local record-size ceiling remains.

## Alternatives considered

**Keep a Gateway frame ceiling as the OOM fix.** Rejected: it is checked after the frame string exists, so it does not prevent the allocation it names, and it replaces a large but valid history record with a Session that cannot open.

**Reject model requests or history records above a local byte ceiling.** Rejected: a local byte limit turns valid long-context use into a refusal, including requests within a model's 1M-token capacity. Provider-reported size failures remain possible, while the display page budget keeps only its request-splitting role.

**Only add semantic lazy loading in Chat.** Useful for client transfer and retained UI data, but it does not remove the Host's complete log, cold observation copies, or full-log projection folds. It cannot be the OOM fix by itself.

**Delete or rewrite compacted events in durable storage.** Rejected: Session logs are append-only, and history, replay, fork, audit, and format migration rely on the complete sequence. Only memory residency is released.

**Unload idle Sessions instead of bounding active ones.** Insufficient as the primary fix: an actively used Session can grow without bound, and Host Agent ownership has no client reference count to drive safe unload alone.

**Keep page budgets as the main fix.** They reduce one serialized response; they still start from a complete log observation and leave active-Session retention unchanged.

**Release any historical prefix once it is durable.** Rejected for the first slice: a durable prefix can still be referenced by the current surface, an in-flight read, token metering, fork, or a late projection. Releasing only exact originals retired by a committed replacement proves the current-surface invariant first; broader prefix eviction remains deferred.

**Suppose a released body by folding the resident window.** Rejected: a projection or state cell that silently folds only resident events would look complete while missing history. Those reads report `SESSION_STATE_HISTORY_UNAVAILABLE` or read storage explicitly.

## Deferred

- **Summary-only Session open.** Session opening still loads one bounded raw history page, and Follow still acquires an observation for exact projection baselines. An open mode that omits the raw conversation facet while keeping live assistant output, approvals, questions, and prompt-echo behavior is not implemented.
- **Cold Follow activation memory.** The 100-turn cold activation case still retains the complete writable Agent Session log and its model context: the streaming projection baseline removes the duplicate observation copy, but activation fails with a fatal heap error at 128 MB and 160 MB and needs a 192 MB old-space gate. OOM terminates the Host process rather than producing a recoverable page error, although the durable Session log is unaffected and the Turn reopens as interrupted.
- **Crash-scale record materialization.** A single record or append-origin source group above `historyPageBytes` ships whole, and no record-size ceiling rejects it. The Host reader can therefore materialize a crash-scale record; reading large records in pieces or by reference remains deferred.
- **Retained failed-attempt display.** Raw partial output from a failed attempt is durable in `assistant/attempt`, but Chat and Trajectory reset their visible drafts on retry and do not render a retained partial-attempt viewer. The product decision above keeps retry and continuation user-initiated; a continuation or partial-UI plan remains deferred.
- **General memory bounds.** Only compaction- and prune-retired bodies are released; general prefix or log-only eviction, projection-cache domain bounds, and cold token-meter or telemetry replays after release remain future work. Telemetry history capture reports released history as unavailable with a warning; new reads use `readEvents()`.
- **Transitional synchronous reads.** `eventAt()` and `snapshotEvents()` remain for existing consumers and fail with `SESSION_EVENT_UNAVAILABLE` on released bodies; the migration direction is owned by the [synchronous-read deprecation note](2026-09-09-deprecate-synchronous-session-event-reads.md).

## Consequences

- Active-Session memory is bounded by the working set and the number of explicitly released bodies; it no longer scales with the full historical log. Released bodies remain in durable storage and are readable through `readEvents()`, history pages, fork, replay, and restore.
- Paging a large Session no longer requires a complete in-memory event graph: the page walk completes under a 128 MB old-space limit where the complete-history control fails, and retained heap stays flat as history grows fourfold.
- Eviction is conservative: only exact retired originals whose replacement is committed and durable are released. Broader budget relief comes from pausing Gateway source production and evicting unpinned observations rather than deleting history.
- Cold Follow openings fold their projection baseline through a bounded stored read rather than materializing the complete log, and retain event bodies only under a fixed estimated-size cap. Cold Agent activation still retains the complete writable Session log and model context, so activation needs more old space than the projection opening. The shipped Chat opening still carries one bounded raw page.
- DSH does not pre-enforce provider request bytes; a provider can report a size failure, while compaction shrinks its own summary range under that code or a context-limit failure.
- A selected record or append-origin source group above `historyPageBytes` ships whole; no local hard ceiling rejects it. Crash-scale records can therefore be materialized by the Host reader until chunked or reference delivery exists.
- The Web default keeps Chat as the first View and moves the Summary list inside Trajectory; the view row appears whenever Chat and Trajectory are both registered. The coding view keeps withholding Trajectory and code diffs.

## Related

- [Byte-bounded Session history pages](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.md) — the prior budget and tests this decision keeps passing.
- [Large-history memory gates](../../implemented/testing/2026-12-16-large-history-memory-gates.md) — constrained-heap page walking, release retention, and the complete-log negative control.
- [Session observations and projection-owned client state](../../implemented/architecture/2026-08-25-session-observations-and-projection-owned-client-state.md) — exact read cuts and client state ownership this decision preserves while changing how much history is materialized.
- [Deprecate synchronous reads of arbitrary Session events](../../implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md) — the API migration direction that makes storage-backed historical reads possible.
- [Session data is a service](../../implemented/architecture/2026-12-01-session-data-service.md) — the data seam extended with bounded reads and release.
- [Session state ownership](../../implemented/architecture/2026-12-07-session-state-ownership.md) — the state-map contract that reports unavailable late-projection hydration instead of folding a partial log.
- [Session](../../../../docs/subsystems/session.md) — append-only event authority, surface derivation, and restore semantics.
- [Compaction](../../../../docs/subsystems/compaction.md) — committed replacement and shadowing semantics that gate body eviction.
- [Conversation](../../../../docs/subsystems/conversation.md) — contiguous event-window and node assembly assumptions the Chat and Trajectory views respect.
- [Session persistence](../../../../packages/session/session-persistence/README.md) — handle ownership, durability barriers, and the range-read seam.
