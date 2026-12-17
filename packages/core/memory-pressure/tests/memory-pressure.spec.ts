/** Soft pressure transitions over a deterministic heap sampler. */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MemoryPressureMonitor, { type MemoryPressureSnapshot } from '../src/index.ts'

const heap = vi.hoisted(() => ({
  heapUsedBytes: 500,
  heapLimitBytes: 1000,
  reads: 0,
  unavailable: false,
}))

vi.mock('../src/heap.ts', () => ({
  readHeap: () => {
    heap.reads += 1
    return heap.unavailable
      ? undefined
      : { heapUsedBytes: heap.heapUsedBytes, heapLimitBytes: heap.heapLimitBytes }
  },
}))

const contexts: Context[] = []

beforeEach(() => {
  heap.heapUsedBytes = 500
  heap.heapLimitBytes = 1000
  heap.reads = 0
  heap.unavailable = false
})

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  vi.useRealTimers()
})

function monitorContext(): Context {
  const ctx = new Context()
  contexts.push(ctx)
  return ctx
}

describe('MemoryPressureMonitor', () => {
  it('enters soft pressure at the upper ratio and clears only at the lower ratio', async () => {
    vi.useFakeTimers()
    const ctx = monitorContext()
    const events: MemoryPressureSnapshot[] = []
    ctx.on('memory-pressure/transition', (state) => { events.push(state) })
    await ctx.plugin(MemoryPressureMonitor, {
      sampleIntervalMs: 1000,
      softHeapRatio: 0.8,
      resumeHeapRatio: 0.7,
    })

    expect(ctx.memoryPressure.snapshot).toMatchObject({
      level: 'normal', heapUsedBytes: 500, heapLimitBytes: 1000, samples: 1,
    })

    heap.heapUsedBytes = 800
    vi.advanceTimersByTime(1000)
    expect(events.map(event => event.level)).toEqual(['soft'])
    expect(ctx.memoryPressure.snapshot).toMatchObject({
      level: 'soft', samples: 2, softTransitions: 1, resumedTransitions: 0,
    })

    heap.heapUsedBytes = 750
    vi.advanceTimersByTime(1000)
    expect(events.map(event => event.level)).toEqual(['soft'])
    expect(ctx.memoryPressure.snapshot.level).toBe('soft')

    heap.heapUsedBytes = 700
    vi.advanceTimersByTime(1000)
    expect(events.map(event => event.level)).toEqual(['soft', 'normal'])
    expect(ctx.memoryPressure.snapshot).toMatchObject({
      level: 'normal', samples: 4, softTransitions: 1, resumedTransitions: 1,
    })
  })

  it('covers an already-soft heap on the first sample', async () => {
    vi.useFakeTimers()
    heap.heapUsedBytes = 900
    const ctx = monitorContext()
    const events: MemoryPressureSnapshot[] = []
    ctx.on('memory-pressure/transition', (state) => { events.push(state) })

    await ctx.plugin(MemoryPressureMonitor, { softHeapRatio: 0.8, resumeHeapRatio: 0.7 })

    expect(events.map(event => event.level)).toEqual(['soft'])
    expect(ctx.memoryPressure.snapshot).toMatchObject({
      level: 'soft', samples: 1, softTransitions: 1, resumedTransitions: 0,
    })
  })

  it('stops sampling when the service unloads', async () => {
    vi.useFakeTimers()
    const ctx = monitorContext()
    await ctx.plugin(MemoryPressureMonitor, { sampleIntervalMs: 1000 })
    const reads = heap.reads

    await ctx.fiber.dispose()
    heap.heapUsedBytes = 900
    vi.advanceTimersByTime(5000)

    expect(heap.reads).toBe(reads)
  })

  it('stays normal and starts no timer when the runtime exposes no heap reading', async () => {
    vi.useFakeTimers()
    heap.unavailable = true
    const ctx = monitorContext()
    await ctx.plugin(MemoryPressureMonitor, { sampleIntervalMs: 1000 })

    expect(ctx.memoryPressure.snapshot).toEqual({
      level: 'normal',
      heapUsedBytes: 0,
      heapLimitBytes: 0,
      sampledAt: 0,
      samples: 0,
      softTransitions: 0,
      resumedTransitions: 0,
    })
    expect(heap.reads).toBe(1)
    vi.advanceTimersByTime(5000)
    expect(heap.reads).toBe(1)
  })

  it('rejects a resume ratio that cannot clear the soft threshold', async () => {
    const ctx = monitorContext()
    await expect(ctx.plugin(MemoryPressureMonitor, {
      softHeapRatio: 0.8,
      resumeHeapRatio: 0.8,
    })).rejects.toThrow('resumeHeapRatio')
  })
})
