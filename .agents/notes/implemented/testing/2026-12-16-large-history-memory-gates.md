# Agent Note: Large-history memory gates

Status: implemented

English | [中文](2026-12-16-large-history-memory-gates.zh.md)

## Problem

The Host reads history through bounded stored windows and message- and byte-bounded pages, and a committed surface replacement releases its retired original bodies after durability. Semantic tests can pass while a path still materializes the complete event graph or retains released bodies; the existing `session-open` cases cover cold opening and first-history delivery, not all-page walking or release retention. A long Session is opened and scrolled on reconnect and navigation, so either regression restores the out-of-memory failure.

## Decision

The required benchmark lane now runs the page-walk, surface-release, and cold-activation memory gates with their controls in [session-open.bench.ts](../../../../benchmarks/session-open/session-open.bench.ts). The cases use the compiled worker in [session-open.worker.ts](../../../../benchmarks/session-open/session-open.worker.ts), fresh child processes, private temporary roots, and the fixed fixtures generated from the reviewed synthetic released-v0 generator through the existing Agent-resume migration before measurement. The timing endpoint remains owned by the [archived Session-open performance gate](../../archived/testing/2026-09-04-session-open-performance-gate.md); these cases add no wall-clock budget.

Fixtures use the existing 25-turn large-event workload and a 100-turn workload with four times the turns. The 25-turn input has 6,550 released events and 38,581,872 logical bytes; the 100-turn input has 26,200 released events and 154,328,799 logical bytes. Each turn is one user prompt and one assistant reply with 200 text and 50 reasoning deltas, each carrying 2,048 characters of filler. Current-format migration collapses delta records, so the measured files contain 152 and 602 records. No recorded Session or user material is used.

`first-history` and `first-history-encoded` open both the 25- and 100-turn copies under `--max-old-space-size=128`. The cold projection observation streams the stored events through the bounded read window, validates each surface transition, folds every live state, and installs state cells without materializing the log. It retains event bodies only while their estimated JavaScript graph fits a fixed 26 MiB cap and releases that array when the cap would be exceeded. Both fixtures exceed the cap, so retained heap stays at 3.0 MB for plain delivery and 8.9 MB for encoded delivery; growth between the 25- and 100-turn cases is limited to 8 MB and each retained heap to 16 MB. The same two cases also run against the 100-turn root after `surface-release` under the same heap limit.

`history-pages` follows the production `HistoryController.events` path from the cold stored file with `maxMessages: 500`, a `{ minMessages: 50, minTurns: 2 }` turn window, and `beforeSeq` until the page reports no older events. It runs with `--max-old-space-size=128`. `history-complete` opens a complete `SessionQuery.observeSession` for the 100-turn copy, reads every event, and retains the result; it is the old complete-log path and must fail that same heap limit.

`agent-resume-observed` models a cold Web-style opening: it takes a `SessionQuery.observeSession` lease and keeps it held while `AgentRegistry.resume` activates the Session, then releases the lease. The observation uses the streaming projection baseline; Agent activation still retains the complete writable Session log and its model context, so this case uses `--max-old-space-size=192` rather than the 128 MB page-walk limit. The 100-turn fixture fails with a fatal heap error at 128 MB and 160 MB; `agent-resume` and `agent-resume-observed` both complete at 192 MB.

`compacted-all-history-pages` first runs `surface-release` on a copied 100-turn root so the replacement message is durable and retired bodies are released, then runs `history-pages` against that compacted root under `--max-old-space-size=128`. A page containing a replacement message or a `sourceEventSeqs` citation requires complete-surface proof. `validateStoredHistorySurface` first validates with content-free surface shells and request headers, and restarts with full surface bodies when the prefix contains a registered message-projection event; `session-store` unit tests cover replacement, tool-result rewrite, system-head protection, and the projection restart. Before the compact validation path, this page walk failed at 128 MB and 160 MB and passed at 192 MB because the validator retained the pre-replacement surface bodies.

`surface-release` opens the 25- and 100-turn copies for write, restores and announces the Session, preserves a `system/message` at surface node 0 when present, replaces the remaining surface with one user message, awaits the Session flush, and calls `releaseRetiredEvents` with the exact retired surface sequences. `surface-retain` performs the same replacement and flush but skips release. The retain control shows that the released bodies are otherwise still live.

The provider and compaction limits have separate fast tests rather than a memory benchmark: `llm-deepseek` and `llm-pi-ai` reject an over-limit serialized body before dispatch with `REQUEST_TOO_LARGE` and no recorded HTTP request, and expose `maxRequestBytes` through resolved model metadata; `compaction-basic` shrinks an over-limit summary range within one transaction and commits once, preserves the structured error without a summary when no smaller balanced prefix fits, and preflights same-route overflow, configured summary targets, and manual compaction against the summary route context; `llm-retry` proves an always-mode route does not retry `REQUEST_TOO_LARGE` without downstream progress. `session-controller` tests cover the hard `historyRecordBytes` ceiling at the exact record boundary, rejection of an oversized record from both a page and a follow opening, and rejection of an append-origin source group whose records each fit individually. These tests still do not cover a crash-scale record materialized before the post-read ceiling check; they also do not add a Summary-only cold-open path.

### Measurement

| Item | Content |
|---|---|
| Workload | Fixed 25- and 100-turn synthetic Sessions. Each sample copies a prepared current-format zstd JSONL file into its own temporary root. |
| Entry path | Built Host worker under plain Node. The parent prepares the current-format copies through the existing Agent-resume worker outside the measured intervals. `history-pages` uses the production `HistoryController.events` path, including on a root already compacted by `surface-release`; `history-complete` uses Session Query plus complete event reads; `agent-resume-observed` holds a Session Query observation while Agent resume activates the Session; the release cases use Session Store restore, enter, announce, flush, and `releaseRetiredEvents`. |
| Timing | The memory gates have no wall-clock budget. Worker elapsed milliseconds are logged for context. |
| Memory | `history-pages` requires at most 8 MB retained-heap growth from the 25-turn to the 100-turn walk under a 128 MB old-space limit; the same walk after surface replacement must also complete under that limit. `history-complete` must fail it. `first-history` and `first-history-encoded` must complete under 128 MB with at most 8 MB retained-heap growth and at most 16 MB retained heap; their compacted variants must also complete under 128 MB. `agent-resume` and `agent-resume-observed` must complete the 100-turn cold activation under a 192 MB old-space limit. `surface-release` requires at most 8 MB retained-heap growth from the 25-turn to the 100-turn release under the normal heap, and the 100-turn retain control must keep at least 64 MB more heap. Retained heap is the post-GC heap delta across the scenario; the large page-walk, release, first-history, compacted first-history, and cold-activation cases also report whole-process peak RSS through `recordPeakMemory`. |
| Completed checks | The page walk returns more than one page and more records for the larger fixture, and the compacted page walk returns every stored event after the replacement. The release cases report `released: true` and the retain control reports `released: false`. The complete-history child exits non-zero with a fatal heap message without timing out. The cold-activation workers report 602 events; the first-history and compacted first-history workers report records and encoded bytes. |
| Excluded | Browser and Client rendering memory, the in-process Connection carrier, network and model latency, wall-clock performance judgement, SQLite, and seeded or non-Zstandard Sessions outside the measured JSONL current-format path. |

## Calibration

The new limits are fixed source constants and are not scaled by CPU speed. The constrained page walk and cold projection first-history cases use 128 MB of old space; their retained-heap growth is allowed at most 8 MB while the input grows fourfold, each retained heap is capped at 16 MB, and the retain control must save at least 64 MB against release. The 25-turn complete graph fit under an 80 MB old-space limit in an exploratory run, so the control uses 100 turns. Cold activation uses 192 MB, the smallest measured old-space limit that fits the streaming projection observation alongside the retained writable Agent Session.

Reference samples on an Apple M4 (Virtual) with macOS 15.7.7 and Node 26.15.0:

| Case | Reference measurement |
|---|---|
| `history-pages`, 25 turns | 13 pages, 152 records, 1.46 s, retained heap -0.6 MB, peak RSS 405.1 MB |
| `history-pages`, 100 turns | 50 pages, 602 records, 20.33 s, retained heap -0.6 MB, peak RSS 903.5 MB |
| `history-complete`, 100 turns | No report; child signal SIGABRT; fatal message `Reached heap limit Allocation failed - JavaScript heap out of memory` |
| `surface-release`, 25 turns | Released; retained heap 1.0 MB; peak RSS 249.1 MB |
| `surface-release`, 100 turns | Released; retained heap 1.1 MB; peak RSS 660.8 MB |
| `surface-retain`, 100 turns | Not released; retained heap 149.0 MB; peak RSS 653.6 MB |
| `first-history`, 25 turns, 128 MB | 13 records; 0.18 s; retained heap 3.0 MB; peak RSS 373.1 MB |
| `first-history`, 100 turns, 128 MB | 13 records; 0.50 s; retained heap 3.0 MB; peak RSS 578.8 MB |
| `first-history-encoded`, 25 turns, 128 MB | 13 records, 3,091,231 encoded bytes; 0.17 s; retained heap 8.9 MB; peak RSS 347.1 MB |
| `first-history-encoded`, 100 turns, 128 MB | 13 records, 3,104,676 encoded bytes; 0.50 s; retained heap 8.9 MB; peak RSS 595.6 MB |
| `first-history-compacted`, 100 turns, 128 MB | 15 records; 1.17 s; retained heap 2.8 MB; peak RSS 606 MB |
| `agent-resume`, 100 turns, 192 MB | 602 events; 0.16 s; retained heap 147.1 MB; peak RSS 571.3 MB |
| `agent-resume-observed`, 100 turns, 192 MB | 602 events; 0.33 s; retained heap 147.7 MB; peak RSS 667.5 MB. Exploratory limits: 128 and 160 MB failed with a fatal heap error; 192 MB passed. |
| `compacted-all-history-pages`, 100 turns, 128 MB | 50 pages, 604 records; retained heap -0.5 MB; peak RSS 711.7 MB. Before compact validation: 128 and 160 MB failed with a fatal heap error, 192 MB passed. |

These are local reference measurements, not host-CI measurements. The negative control depends on Node's old-space behavior at 128 MB; if the fixture or the runtime changes enough that the complete graph fits, the control fails and the fixture must be recalibrated rather than the passing path relaxed.

## Alternatives considered

- **Extend only the existing first-history constrained-heap case.** It checks the first delivered snapshot, not walking every page or retaining a live Session after release. A regression in older-page reads or in eviction would pass it.
- **Use peak RSS as the retained-memory gate.** Peak RSS includes shared libraries, the parent process baseline, and native allocations; it does not show whether released message bodies remain reachable from the Session. The page gate therefore uses a constrained old-space process plus the post-GC retained-heap delta, while peak RSS remains reported as a separate whole-process measurement.
- **Keep lowering the heap limit with the 25-turn fixture.** The complete 25-turn graph still fit under 80 MB old space. A 100-turn fixture makes the complete graph exceed the fixed 128 MB limit while the stored window that a page read scans remains small.
- **Use a package-local `.perf.ts` diagnostic.** A diagnostic can illustrate the problem but does not join the required lane or block a regression. The benchmark tree already owns the synthetic Session fixtures, compiled workers, private roots, and constrained-heap runner.
- **Run the fixture setup inside each measured worker.** Migration and current-format preparation would be charged to the memory endpoint and would share the constrained heap with the measured read. The parent prepares each source once and copies it before the child starts.
- **Gate cold activation at the 128 MB projection-baseline limit.** Rejected: the streaming projection opening fits 128 MB, but Agent activation retains the complete writable Session log and its model context and fails below 192 MB on this fixture. The activation gate stays at 192 MB; first-history and compacted first-history use 128 MB.
- **Skip complete-surface validation for pages with replacements or source citations.** Rejected: durable storage is untrusted and cross-event surface proof is part of page correctness. The validator keeps the proof while retaining only metadata until a projection event needs payloads.

## Consequences

The required lane now exercises history paging and surface release in addition to cold opening and first history. On the reference machine the new memory tests take about 26 seconds, including migration of the 25- and 100-turn sources; the 100-turn worker also raises peak RSS during page reads. The memory-limited lane must accommodate these samples within its normal 4 GiB and 8 GiB caps.

The gates cover the Host's JSONL current-format unseeded Session path, including the system prompt that surface replacement must preserve. They do not cover browser memory, the in-process Connection carrier, SQLite, or storage backends without a release capability. The retained-heap measure includes the mounted Host projection state in the benchmark worker, so state that grows with history counts against the same limit. The streaming projection observation retains event bodies only while their estimated graph fits its cap and releases them when the cap would be exceeded; a log containing a registered message-projection event falls back to the complete read and still pays complete-surface memory. Cold activation still retains the complete writable Agent Session log and its model context, so activation is gated at 192 MB while first history, paging (including compacted roots), and post-release retention run under 128 MB. A selected record or append-origin source group over the hard `historyRecordBytes` ceiling fails with `session/history-record-too-large` instead of shipping whole, but the check runs after the selected page is read; a crash-scale record can therefore still be materialized by the Host before rejection, and the gates do not impose a pre-read limit, reference, or chunked delivery.

The passing page walk shows that all pages can be delivered under the heap limit that the complete event graph fails. The complete-history control is expected to fail; a future change that makes it pass is a fixture-calibration signal, not a reason to relax the page-walk limit. The serve, fork, replay, and projection tests remain the functional authority; the benchmark checks only completion, page and record counts, release outcome, and retained memory.
