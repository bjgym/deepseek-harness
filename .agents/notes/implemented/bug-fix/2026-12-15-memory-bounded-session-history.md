# Agent Note: Byte-bounded Session history and Remote stream frames

Status: implemented

English | [中文](2026-12-15-memory-bounded-session-history.zh.md)

## Problem

A long-lived Host retained complete active Session logs, and history follow openings could serialize one page of tens of megabytes. The observed crash had 3,920 events in two Turns, about 59 MB of records and 117 MB of JSON. The Gateway serialized each downlink item in full before its 1 MB outbox check, so eight waiting snapshots pinned about 255 MB in pending WebSocket writes. Six active logs plus those frames reached the 2.25 GB V8 heap limit. Message and Turn counts bounded the number of messages but not their bytes.

## Decision

- `SessionController.historyPageBytes` is the soft encoded-byte budget for one history page or follow opening (4 MiB default). The Host counts the complete encoded frame, including header, projections and assistant-stream baseline, and cuts at a record boundary without splitting the source group of an append-origin message. A replacement message's `sourceEventSeqs` lists the range it shadows; those events are not one contiguous page group, so they do not block the cut. A single over-budget record or append-origin source group, and fixed follow metadata, still ship whole. The API still reports `hasMore`; the Client keeps its progressive page loading.
- `TypertGatewayService.streamFrameBytes` limits one encoded downlink item frame (16 MiB default); an item above it fails its logical stream with `gateway/downlink-overflow` while the socket and other streams stay open. The Gateway waits for the connection backlog before requesting or sending the next source item; the outbox no longer gates only after serialization.
- The Host producer owns its value bound. The Gateway ceiling is generic containment for other producers; history rules stay in SessionController. Long-lived Session logs still retain the complete event sequence in memory; that storage migration remains separate.

## Alternatives considered

**Bound only the message count.** It cannot cap tool results or event payloads; a page with fewer than 50 messages can still serialize tens of megabytes.

**Truncate oversized messages or result content.** It would lose durable history that the Client must render and that replay may need, and violates the Session's no-silent-truncation contract.

**Add only a Gateway frame ceiling.** The producer still allocates the whole JSON string before the Gateway measures it, so a multi-hundred-megabyte snapshot could fail the process before the ceiling rejects it. A ceiling is the hard containment behind a bounded page, not a substitute for one.

**Chunk each item inside the Gateway.** A generic transport cannot split a JSON value without a streaming encoder and protocol reassembly; Session pages already paginate at record boundaries, so the producer's result is the natural bound.

## Consequences

- Normal pages under the default budget keep their previous message and Turn cutoff; history pages and follow openings above the budget return fewer records and rely on existing `hasMore`/`loadOlder`/`loadThrough` behavior. The Host measures encoded event sizes before returning the page, adding serialization work proportional to the selected page.
- A single event larger than the budget or fixed follow metadata larger than the budget can still exceed the soft page budget; the Gateway frame ceiling is the hard limit. Fixing those needs payload references or chunked records, owned by the Session and tool layers.
- The Gateway requests each source item only after connection capacity is available, preserving production ordering while tightening backpressure. The default 16 MiB frame limit can reject previously accepted large custom stream items; the upgrade guide names the config field.
- A dedicated benchmark (`session-open/large-event/first-history-encoded`) builds a 25-Turn, 6,550-event Session whose complete history is about 38.6 MB; under a 128 MB old-space limit the bounded path returns 12 records and encodes a 3.09 MB snapshot. The existing required session-open budgets still pass.
- A recorded-session check over eight large Sessions measured first follow openings: the unfixed build sent 141.8 MB total with a 43.3 MB maximum frame; the fixed build sent 31.7 MB total with a 4.19 MB maximum frame, and the paged 9,990-event Session returned every event without gaps. Treating a replacement message's `sourceEventSeqs` list as a source group would ship a 51.6 MB page on one recorded Session; the regression test pins that cut.
- On one mux connection with eight concurrent Session follow streams and a paused Client, the unfixed build aborted with a JavaScript heap OOM at both a 768 MB heap limit (eight openings of one recorded Session) and a 1,024 MB limit (eight different recorded Sessions); the fixed build completed both at the same limits.
- Windowed storage reads and removing complete active-log retention remain follow-up architecture work; the control stream baseline and other Gateway producers are outside this byte budget.
