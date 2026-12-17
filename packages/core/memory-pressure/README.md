---
description: "Host-wide soft V8 heap pressure monitoring and transition events for services that shed optional work."
kind: "package-reference"
---

# @deepseek-ai/dsh-memory-pressure

English | [中文](README.zh.md)

## Summary

Mount `@deepseek-ai/dsh-memory-pressure` to expose `ctx.memoryPressure` and the `memory-pressure/transition` event. The service samples the Host V8 heap against its configured heap limit, enters soft pressure at an upper ratio, and clears it at a lower ratio so consumers can evict caches or pause optional source production. It owns no Session data, rejects no valid history record, and makes no model call; the latest snapshot and transition counters remain Host-only.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this plugin to publish one Host-wide soft pressure signal. The base bundle already mounts it; a profile can override its thresholds or disable the row when a different resource policy owns the process.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `sampleIntervalMs` | `1000` | Milliseconds between heap samples; accepted from 1 through 2,147,483,647 |
| `softHeapRatio` | `0.8` | Heap-used ratio at or above which the monitor enters soft pressure |
| `resumeHeapRatio` | `0.7` | Heap-used ratio at or below which soft pressure clears |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-memory-pressure) lists every accepted field. `resumeHeapRatio` must be less than `softHeapRatio`; the plugin rejects a configuration that cannot form a hysteresis band before starting its sampler.

```yaml
- name: '@deepseek-ai/dsh-memory-pressure'
  config:
    sampleIntervalMs: 1000
    softHeapRatio: 0.8
    resumeHeapRatio: 0.7
```

### Reading pressure

`ctx.memoryPressure.snapshot` returns the latest sample: `level` is `normal` or `soft`, the byte fields record heap usage and the V8 heap limit, `sampledAt` records the sample time, and `samples`, `softTransitions`, and `resumedTransitions` are cumulative counters since this service started. React to the `memory-pressure/transition` event for later level changes. The service takes an initial sample during initialization and emits when that sample is soft, so a consumer mounted after the service can read `snapshot` to obtain the current level.

The level changes from `normal` to `soft` when `heapUsedBytes / heapLimitBytes` reaches `softHeapRatio`, and returns to `normal` only when the ratio falls to `resumeHeapRatio` or below. A non-positive heap limit leaves the current level unchanged. The event carries the same snapshot as `ctx.memoryPressure.snapshot` at the transition.

The service starts no other work on pressure. Consumers decide what to release or pause: for example, [Session Query](../../session-query/session-query/README.md#observation-cache) evicts every unpinned prepared observation when soft pressure is announced, stops caching new prepared observations while pressure remains soft, and reloads an evicted Session on demand, while the [Gateway](../../api/gateway/README.md) pauses source production for streams carried by its Remote mux until pressure clears. A listener that throws is logged by the service and later samples continue.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The sampler reads `process.memoryUsage().heapUsed` and `v8.getHeapStatistics().heap_size_limit`. A Host runtime that exposes neither Node heap API, such as the WebWorker preview, activates with the zeroed `normal` snapshot and starts no timer. Otherwise the service keeps one frozen primitive snapshot and a single interval timer; the timer is registered through the service context effect and is `unref()`ed, so it does not keep a Host process alive, and unloading the plugin clears it. The service itself performs no cache eviction, I/O, or Session access.

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `MemoryPressureMonitor`: configuration, sampling, hysteresis, snapshot, timer lifecycle, transition event |
| [`src/heap.ts`](src/heap.ts) | Node heap and V8 limit read used by the sampler |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Working-set Session memory](../../../.agents/notes/implemented/architecture/2026-12-16-working-set-session-memory.md) — why the Host signals pressure and leaves eviction decisions with resource owners.
- [Session Query observation cache](../../session-query/session-query/README.md#observation-cache) — the prepared-observation eviction consumer.
- [Base bundle](../../bundle/base/README.md) — the shipped composition that mounts this monitor.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package monitors Host heap state and announces transitions; it adds no prompt, message, schema, tool, or Session event.

#### KV Cache effect

No direct effect; the package adds no request content and invalidates no model-visible prefix.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define the signal's current scope; they are package constraints rather than a general memory policy.

- **Only the V8 heap is sampled** — the ratio uses `heapUsed` against `heap_size_limit`; RSS, external memory, ArrayBuffers, and native allocations are outside this signal.
- **No heap signal in browser-like Hosts** — the WebWorker preview installs partial Node shims without `process.memoryUsage` or V8 heap statistics; the monitor stays `normal` there and consumers keep optional work enabled.
- **Sampling is periodic** — a spike between samples can be missed until the next sample; `sampleIntervalMs` controls the cadence.
- **Consumers own the response** — this service evicts nothing and pauses nothing itself; its value depends on listeners that release caches, pause source production, or defer optional work.
- **No durable transition history** — only the latest snapshot and cumulative counters are retained in memory; reloading the plugin resets them.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
