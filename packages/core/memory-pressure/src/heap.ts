/** One Host heap reading used by the memory-pressure sampler. */

import { getHeapStatistics } from 'node:v8'

/** Heap usage against the V8 heap limit, in bytes. */
export interface HeapReading {
  readonly heapUsedBytes: number
  readonly heapLimitBytes: number
}

/**
 * Sample the process heap against the V8 heap limit.
 * @returns current heap-used bytes and the process heap limit.
 */
export function readHeap(): HeapReading {
  return {
    heapUsedBytes: process.memoryUsage().heapUsed,
    heapLimitBytes: getHeapStatistics().heap_size_limit,
  }
}
