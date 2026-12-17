# Agent Note: Working-set Session memory for durable history

Status: proposed

English | [中文](2026-12-16-working-set-session-memory.zh.md)

## Problem

A long-lived Host retains every active Session's complete event log and makes extra full copies when history or Follow reads it. `ReadonlyArraySessionData` owns every event body; `Session` keeps another full event array for surface derivation; `snapshotEvents()` retains complete snapshots; a cold [SessionObservation](../../../../packages/session-query/session-query/src/observation.ts) opens the complete stored log before `history()` cuts a page. JSONL range reads still decode the whole artifact, SQLite read opens can warm a whole cold archive, and missing projection checkpoint rows fold the complete log. The page byte budget from [the prior mitigation](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.md) limits one encoded response, and Gateway backlog backpressure limits queued frames, but neither removes the full-log read or continued retention.

The failure is memory proportional to complete Session history rather than to current work. A Gateway frame ceiling was rejected as a remedy because it is checked after JSON allocation and turns a large but valid record into a Session that cannot open.

## Proposal

- Keep the append-only persisted Session log as the complete authority. Change Host memory to a working set: [SessionData](../../../../packages/core/session-data/src/data.ts) gains a storage-backed event-log contract with a pinned durable watermark, a sparse resident window, asynchronous range reads, and a streaming scan that never returns a sparse or silently shortened result. A Session without a live storage read capability remains fully resident instead of silently losing access.
- Keep the current LLM surface, active Turn/Step, claimed inbox and pending tool work, current compaction input, and projections required by active views. Release a body only after its owning storage confirms durability, the committed surface no longer references it, and no in-flight operation holds it. The durable cut, not UI rendering, authorizes eviction.
- Evict the exact originals retired by a committed compaction replacement or tool-result prune first. The replacement must be committed and durable, the surface must not reference the original, and no in-flight operation may hold the range. General prefix or log-only eviction waits for later slices.
- Remove duplicate full-history arrays rather than stacking eviction over them. `Session` currently keeps its own complete log beside `SessionData` and derives sequence from that array; it needs an explicit log cursor and current-surface view while historical access moves to data-owned reads.
- Split historical reads from current-surface reads. Synchronous consumers that only inspect current nodes keep a synchronous surface accessor; arbitrary historical seqs use range reads or a streaming scan. A late-registering projection hydrates asynchronously from storage or checkpoints, or reports unavailable; folding only the resident window must never appear complete.
- Add an optional pinned read-window capability to the [SessionPersistence service](../../../../packages/session/session-persistence/src/index.ts): `openReadWindow` returns a window fixed to one header, inherited cut, and stored event count, or `undefined` when the backend cannot serve it. Opening does not take write ownership or materialize the complete log; later representation changes reject reads with `SessionReadWindowUnavailableError`. JSONL decodes only overlapping append frames and proves or streams the tail for interrupted-turn closers; SQLite serves inline rows without read-open warming and declines archived rows; historical generations fall back initially. Fallback is correct, not bounded.
- Serve human history pages from bounded backward reads that honor the existing message, Turn, source-group, and byte cut rules and read across chunk boundaries to close a source group; pages whose selected records need complete-log surface validation use the complete observation path until storage-backed validation watermarks exist. Keep Follow's exact projection baseline on the current path until every required wire key is available at the pinned cut from exact checkpoints plus a bounded suffix; the fail-soft hint is not exact.
- Make default Web Chat a host-owned paged summary read: user messages, the replies the current preference displays, status and errors, and detail references. Do not make message content a whole-session wire projection: every open and control baseline carries every wire key, so new messages would resend it. Details use a separate contiguous range; the raw event window is never hole-punched. Session opening currently always retains the raw conversation facet, so summary-first needs an open mode that omits it while keeping live assistant output, approvals, questions, and prompt-echo behavior.
- Treat budgets as cache and queue control: under pressure evict cached pages, release eligible bodies, pause source production through existing backpressure, and defer expensive new work. Do not reject a valid record by a semantic size threshold. The current model request is the irreducible working set; if it exceeds provider or process capability, report that at the model/context boundary and keep the Session and its history intact.

## Required foundations

- The session-state registry creates a missing cell by folding the full resident log; it needs asynchronous hydration or an explicit non-serving state before eviction is enabled.
- Compaction marker lookup scans arbitrary historical seqs, token metering can replay from seq 0, fork prefixes are built from synchronous snapshots, and message projections inspect historical positions. Each needs a current-surface path or a storage-backed read before the first eviction slice.
- A Session data view retained after `close()` must keep a storage read capability; otherwise evicting bodies would break the existing read-after-close contract. This capability needs an owner independent of the write lease.
- Exact projection baselines require every wire key, including `summary: false` keys. The projection cache itself is loaded wholesale by its storage domain; bounding that cache is separate work within the final memory envelope.
- JSONL has no sequence index or cheap event count, and compressed artifacts are concatenated frames. Bounded reads either scan structurally to the requested frames or require a rebuildable auxiliary index that never modifies committed generations.

## Migration order

1. Add the storage read capability and pinned history window, then migrate the core log readers and projection hydration without enabling eviction.
2. Enable eviction only for bodies retired by committed compaction replacements, with durable acknowledgement and the current-surface invariant.
3. Serve human history pages and Follow openings through bounded reads, while keeping fallback for unsupported cases.
4. Add the summary-first default view and isolated detail reads; keep raw Chat and Trajectory as coexisting views.
5. Bound projection caches, remaining body classes, and global pressure behavior, with metrics.

## Alternatives considered

**Keep a Gateway frame ceiling as the OOM fix.** Rejected: it is checked after the frame string exists, so it does not prevent the allocation it names, and it replaces a large but valid history record with a Session that cannot open.

**Only add semantic lazy loading in Chat.** Useful for client transfer and retained UI data, but it does not remove the Host's complete log, cold observation copies, or full-log projection folds. It cannot be the OOM fix by itself.

**Delete or rewrite compacted events in durable storage.** Rejected: Session logs are append-only, and history, replay, fork, audit, and format migration rely on the complete sequence. Only memory residency may be released.

**Unload idle Sessions instead of bounding active ones.** Insufficient as the primary fix: an actively used Session can grow without bound, and Host Agent ownership has no client reference count to drive safe unload alone.

**Keep page budgets as the main fix.** They reduce one serialized response; they still start from a complete log observation and leave active-Session retention unchanged.

## Acceptance criteria

- A large current-format Session opens and all its history pages can be walked below a heap limit that cannot hold its complete event graph, with no frame-size or Session-unopenable failure.
- After a compaction replacement becomes durable, GC releases the shadowed original bodies while the derived LLM surface, request header, request context, and tool history match a freshly restored oracle; old history, fork at an old seq, and a new-process restore still return every event.
- A bounded persistence read decodes only the requested range plus the frames it needs, pins its cursor, and returns typed fallback/unavailable behavior for unsupported artifacts instead of a shortened page.
- Follow projection baselines are exact at their pinned cursor; late projection registration either hydrates fully or reports unavailable and never returns a resident-prefix state as complete.
- A single large user message, final answer, or tool result remains inspectable through bounded detail reads and never makes a Session missing or unreadable solely for size.
- Memory benchmarks include a negative control that keeps the old full-log path and fails the tightened heap limit, plus a scaling check that retained memory does not grow with historical log size.

## Risks

- Eviction can appear successful while another array, snapshot, observation cache, projection cell, token-meter replay state, or persistence buffer still references the bodies. Measure memory on real persistence after those owners migrate.
- Asynchronous projection hydration changes registration timing and late-plugin behavior; serving a partial state as truth is worse than reporting unavailable.
- A storage-backed active Session changes API contracts across packages. Synchronous `eventAt` and `snapshotEvents` must be migrated rather than made to silently return gaps.
- JSONL structural scanning, compressed frames, and historical migrations are complex and can trade OOM for slow or fragile reads. Fallback must remain correct and observable.
- A summary-first Chat default changes opening behavior, search/deep-link semantics, and live streaming. It is product-visible and needs its own snapshots and UI validation.
- The irreducible current model request can exceed process or provider capacity. This proposal removes memory proportional to history and duplicates, not the working set.

## Related

- [Byte-bounded Session history pages](../../implemented/bug-fix/2026-12-15-memory-bounded-session-history.md) — the current mitigation and the tests that must keep passing.
- [Session observations and projection-owned client state](../../implemented/architecture/2026-08-25-session-observations-and-projection-owned-client-state.md) — exact read cuts and client state ownership this proposal preserves while changing how much history is materialized.
- [Deprecate synchronous reads of arbitrary Session events](../../implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md) — the API migration direction that makes storage-backed historical reads possible.
- [Session data is a service](../../implemented/architecture/2026-12-01-session-data-service.md) — the data seam this proposal extends with a bounded read capability.
- [Session state ownership](../../implemented/architecture/2026-12-07-session-state-ownership.md) — the state-map contract that requires asynchronous late-projection hydration.
- [Session](../../../../docs/subsystems/session.md) — append-only event authority, surface derivation, and restore semantics.
- [Compaction](../../../../docs/subsystems/compaction.md) — committed replacement and shadowing semantics that gate body eviction.
- [Conversation](../../../../docs/subsystems/conversation.md) — contiguous event-window and node assembly assumptions the summary view must respect.
- [Session persistence](../../../../packages/session/session-persistence/README.md) — handle ownership, durability barriers, and the range-read seam.
