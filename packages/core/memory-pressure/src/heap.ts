/** One Host heap reading used by the memory-pressure sampler. */

import { getHeapStatistics } from 'node:v8'

/** Heap usage against the V8 heap limit, in bytes. */
export interface HeapReading {
  readonly heapUsedBytes: number
  readonly heapLimitBytes: number
}

/**
 * Sample the process heap against the V8 heap limit.
 * A Host environment without Node heap APIs, such as the WebWorker preview,
 * has no usable reading; callers keep their current state.
 * @returns current heap-used bytes and the process heap limit, or `undefined`
 *   when this runtime cannot report them.
 */
export function readHeap(): HeapReading | undefined {
  try {
    return {
      heapUsedBytes: process.memoryUsage().heapUsed,
      heapLimitBytes: getHeapStatistics().heap_size_limit,
    }
  } catch (_heapUnavailable) {
    // Browser-like Hosts install partial Node shims whose heap calls throw or are absent.
    return undefined
  }
}
