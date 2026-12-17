/**
 * Host-wide soft V8 heap pressure monitoring.
 *
 * @module @deepseek-ai/dsh-memory-pressure
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { readHeap } from './heap.ts'

/** Soft-pressure level: `normal` permits optional work, `soft` asks consumers to shed it. */
export type MemoryPressureLevel = 'normal' | 'soft'

/** One sampled pressure state and its running counters. */
export interface MemoryPressureSnapshot {
  /** Current level after hysteresis and before the next sample. */
  readonly level: MemoryPressureLevel
  /** Heap bytes in use at the sample. */
  readonly heapUsedBytes: number
  /** The process V8 heap limit at the sample. */
  readonly heapLimitBytes: number
  /** Epoch milliseconds of the sample. */
  readonly sampledAt: number
  /** Samples taken since the service started. */
  readonly samples: number
  /** Times the monitor entered soft pressure. */
  readonly softTransitions: number
  /** Times the monitor cleared soft pressure. */
  readonly resumedTransitions: number
}

/** Deployment-selected sampling cadence and hysteresis bounds. */
export interface Config {
  /** Milliseconds between heap samples. @default 1000 */
  readonly sampleIntervalMs?: number
  /** Heap-used ratio at or above which the monitor enters soft pressure. @default 0.8 */
  readonly softHeapRatio?: number
  /** Heap-used ratio at or below which soft pressure clears. @default 0.7 */
  readonly resumeHeapRatio?: number
}

type ResolvedConfig = Required<Config>

const DEFAULT_SAMPLE_INTERVAL_MS = 1000
const DEFAULT_SOFT_HEAP_RATIO = 0.8
const DEFAULT_RESUME_HEAP_RATIO = 0.7
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** Resolve the deployment settings, applying the documented defaults. */
function resolveConfig(config: Config): ResolvedConfig {
  return {
    sampleIntervalMs: config.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS,
    softHeapRatio: config.softHeapRatio ?? DEFAULT_SOFT_HEAP_RATIO,
    resumeHeapRatio: config.resumeHeapRatio ?? DEFAULT_RESUME_HEAP_RATIO,
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host-wide soft memory-pressure monitor. */
    memoryPressure: MemoryPressureMonitor
  }

  interface Events {
    /**
     * Announce one memory-pressure level transition with the sampled state.
     * Consumers shed optional work on `soft` and resume it on `normal`; the
     * current state is also readable through `ctx.memoryPressure.snapshot`.
     * @param state - the sampled pressure state at the transition.
     * @mode emit
     */
    'memory-pressure/transition'(state: MemoryPressureSnapshot): void
  }
}

/**
 * Monitor the Host V8 heap and announce soft pressure transitions. Sampling is
 * Host-only, bounded to one timer plus primitive snapshot values, and carries
 * no Session, message, or model-visible data.
 */
export class MemoryPressureMonitor extends Service {
  static Config: z<Config> = z.object({
    sampleIntervalMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
      .default(DEFAULT_SAMPLE_INTERVAL_MS),
    softHeapRatio: z.number().min(0).max(1).default(DEFAULT_SOFT_HEAP_RATIO),
    resumeHeapRatio: z.number().min(0).max(1).default(DEFAULT_RESUME_HEAP_RATIO),
  })

  private readonly config: ResolvedConfig
  private current: MemoryPressureSnapshot

  /**
   * @param ctx - Host context that owns this service and its sample timer.
   * @param config - validated sampling cadence and hysteresis bounds.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'memoryPressure')
    this.config = resolveConfig(config)
    if (!(this.config.resumeHeapRatio < this.config.softHeapRatio)) {
      throw /* plain-error: configuration fails the documented hysteresis invariant before any sampler starts. */ new Error(
        `memory-pressure: resumeHeapRatio (${String(this.config.resumeHeapRatio)}) must be less than softHeapRatio (${String(this.config.softHeapRatio)})`,
      )
    }
    this.current = Object.freeze({
      level: 'normal',
      heapUsedBytes: 0,
      heapLimitBytes: 0,
      sampledAt: 0,
      samples: 0,
      softTransitions: 0,
      resumedTransitions: 0,
    })
  }

  /** Latest sampled pressure state and cumulative transition counters. */
  get snapshot(): MemoryPressureSnapshot {
    return this.current
  }

  /** Take the first sample, then schedule period samples for this service's lifetime. */
  protected [Service.init](): void {
    const initial = readHeap()
    if (initial === undefined) return
    this.sample(initial)
    let timer: NodeJS.Timeout | undefined
    try {
      this.ctx.effect(() => {
        const handle = setInterval(() => { this.sample() }, this.config.sampleIntervalMs)
        handle.unref()
        timer = handle
        return () => {
          clearInterval(handle)
          if (timer === handle) timer = undefined
        }
      }, 'memory-pressure.sampler()')
    } catch (error: unknown) {
      if (timer !== undefined) clearInterval(timer)
      throw error
    }
  }

  /**
   * Read one heap sample, update the state, and announce level transitions.
   * @param reading - the current heap reading; sampled again when omitted.
   */
  private sample(reading = readHeap()): void {
    if (reading === undefined) return
    let level = this.current.level
    if (reading.heapLimitBytes > 0) {
      const ratio = reading.heapUsedBytes / reading.heapLimitBytes
      if (level === 'normal' && ratio >= this.config.softHeapRatio) level = 'soft'
      else if (level === 'soft' && ratio <= this.config.resumeHeapRatio) level = 'normal'
    }
    const transitioned = level !== this.current.level
    const next = Object.freeze({
      level,
      heapUsedBytes: reading.heapUsedBytes,
      heapLimitBytes: reading.heapLimitBytes,
      sampledAt: Date.now(),
      samples: this.current.samples + 1,
      softTransitions: this.current.softTransitions + (transitioned && level === 'soft' ? 1 : 0),
      resumedTransitions: this.current.resumedTransitions + (transitioned && level === 'normal' ? 1 : 0),
    })
    this.current = next
    if (!transitioned) return
    try {
      this.ctx.emit('memory-pressure/transition', next)
    } catch (error: unknown) {
      this.ctx.logger.warn(`memory-pressure: listener failed: ${String(error)}`)
    }
  }
}

export default MemoryPressureMonitor
