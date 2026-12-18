/** Required performance budgets and memory gates for cold Session preparation, history paging, surface release, and Agent resume. */

import { copyFile, mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService, replaySessionFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import { type SessionId, SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import {
  runBuiltBenchmarkWorker,
  type BuiltBenchmarkWorkerRun,
} from '../support/built-worker.ts'
import {
  ciTimeBudget,
  PERFORMANCE_BUDGET_HEADROOM,
} from '../support/calibration.ts'
import { recordPeakMemory, recordTimings, type BenchmarkCase } from '../support/scaling-report.ts'
import type {
  SessionOpenBenchmarkScenario,
  SessionOpenWorkerReport,
} from './session-open.worker.ts'
import {
  SYNTHETIC_CURRENT_GENERATION,
  SYNTHETIC_SESSION_ID,
  SYNTHETIC_SESSION_DIRECTORY,
  SYNTHETIC_CURRENT_FILENAME,
  SYNTHETIC_V0_FILENAME,
  writeSyntheticReleasedV0Session,
  type SyntheticV0SessionShape,
  type SyntheticV0SessionWrite,
} from './synthetic-released-v0-session.ts'
import { writeSyntheticRetrySession, type SyntheticRetrySessionWrite } from './synthetic-retry-session.ts'

/** 200 turns × (500 text + 125 reasoning deltas): 127,400 released-v0 events. */
const SHAPE = { turns: 200, textDeltas: 500 } as const
/** 20 turns × 500 failed attempts: 10,000 each of `llm/retry` and `llm/retry-started`. */
const RETRY_SHAPE = { turns: 20, retriesPerTurn: 500 } as const
/** 25 turns × (200 text + 50 reasoning deltas) with 2 KiB per delta: a history page above the default byte budget. */
const LARGE_EVENT_SHAPE = { turns: 25, textDeltas: 200, deltaPadding: 2_048 } as const
/** Four times the turns of the first-history fixture: its complete event graph exceeds 128 MB while one 64-event window stays page-sized. */
const HISTORY_PAGES_SHAPE = { turns: 100, textDeltas: 200, deltaPadding: 2_048 } as const
/** Fresh processes per normal-heap scenario; the median enforces each timing budget. */
const ATTEMPTS = 5
/** A stuck child is reaped well before the outer test and hook deadlines. */
const WORKER_TIMEOUT_MS = 60_000
/** Old-space pressure check, kept independent from normal-heap timing samples. */
const CONSTRAINED_HEAP_MB = 128
/**
 * A cold Agent activation retains the complete writable Session log and its model
 * context; the streaming projection baseline removes the duplicate observation copy.
 * 192 MB is the smallest measured old-space limit that fits activation.
 */
const COLD_OPEN_HEAP_MB = 192
/** Retained old-space ceiling for a cold projection opening and its first history. */
const FIRST_HISTORY_RETAINED_HEAP_LIMIT_MB = 16
/** Retained old-space growth allowed while the historical log grows fourfold. */
const RETAINED_HEAP_GROWTH_LIMIT_MB = 8
/** Minimum retained-heap saving required when the large history's surface release is skipped. */
const SURFACE_RELEASE_MIN_SAVING_MB = 64

type SessionAccessKind = 'first-open' | 'post-upgrade-reopen'
type SessionBenchmarkEndpoint = 'phases' | 'first-history' | 'agent-resume'
const LARGE_EVENT_CASE: BenchmarkCase = {
  id: 'session-open/large-event/first-history-encoded',
  measures: 'Host delivery and JSON encoding of the first history snapshot for a Session with large embedded event payloads under a 128 MB old-space limit.',
  affects: 'Opening a Session with large tool or message output in the Web client.',
}
const FIRST_HISTORY_CASE: BenchmarkCase = {
  id: 'session-open/large-event/first-history-constrained',
  measures: 'Host delivery of the first history for 25- and 100-turn Sessions with large embedded event payloads under a 128 MB old-space limit; retained heap must stay flat while history grows.',
  affects: 'Opening a long Session with large tool or message output in the Web client.',
}
const FIRST_HISTORY_ENCODED_CASE: BenchmarkCase = {
  id: 'session-open/large-event/first-history-encoded-constrained',
  measures: 'Host delivery and JSON encoding of the first history for 25- and 100-turn Sessions with large embedded event payloads under a 128 MB old-space limit; retained heap must stay flat while history grows.',
  affects: 'Opening and encoding a long Session with large tool or message output in the Web client.',
}
const HISTORY_PAGES_CASE: BenchmarkCase = {
  id: 'session-open/large-event/all-history-pages',
  measures: 'Host walking every history page of 25- and 100-turn Sessions with large embedded event payloads under a 128 MB old-space limit; retained heap must not grow with history length.',
  affects: 'Opening and scrolling through a long Session with large tool or message output in the Web client.',
}
const HISTORY_RELEASE_CASE: BenchmarkCase = {
  id: 'session-open/large-event/retained-after-surface-release',
  measures: 'Retained old-space after replacing the non-system surface messages, flushing, and releasing retired bodies for 25- and 100-turn Sessions.',
  affects: 'Keeping a long active Session open after history compaction.',
}
const COLD_OPEN_CASE: BenchmarkCase = {
  id: 'session-open/large-event/cold-open-activation',
  measures: 'Opening and activating the 100-turn large-event Session through Agent resume, with and without a leased streaming SessionQuery projection observation, under a 192 MB old-space limit.',
  affects: 'Opening a long stored Session from the Session list in the Web client.',
}
const COMPACTED_PAGES_CASE: BenchmarkCase = {
  id: 'session-open/large-event/compacted-all-history-pages',
  measures: 'Walking every history page of the 100-turn large-event Session after a committed surface replacement and retired-body release, under a 128 MB old-space limit.',
  affects: 'Scrolling back through the history of a long compacted Session in the Web client.',
}
const COMPACTED_FIRST_HISTORY_CASE: BenchmarkCase = {
  id: 'session-open/large-event/compacted-first-history',
  measures: 'Delivering the first history of the 100-turn large-event Session after a committed surface replacement and retired-body release, under a 128 MB old-space limit.',
  affects: 'Opening a long compacted Session in the Web client.',
}

const SOURCE_GENERATION_BY_ACCESS = {
  'first-open': 'released-v0',
  'post-upgrade-reopen': SYNTHETIC_CURRENT_GENERATION,
} as const satisfies Record<SessionAccessKind, string>

/** Expected durations on the reference machine before CI scaling and variance headroom. */
const EXPECTED_MS = {
  migrationOpen: 220,
  sessionRestore: 24,
  projection: 14,
  firstOpenFirstHistory: 220,
  reopenFirstHistory: 48,
  reopenAgentResume: 40,
} as const

const MIGRATION_OPEN_BUDGET_MS = ciTimeBudget(EXPECTED_MS.migrationOpen)
/** Standard two-CPU CI reopen samples span 47.4–49.2 ms; 50 ms is the rounded expectation. */
const EXPECTED_REOPEN_CI_MS = 50
const REOPEN_OPEN_BUDGET_MS = Math.ceil(EXPECTED_REOPEN_CI_MS * PERFORMANCE_BUDGET_HEADROOM)
const SESSION_RESTORE_BUDGET_MS = ciTimeBudget(EXPECTED_MS.sessionRestore)
const PROJECTION_BUDGET_MS = ciTimeBudget(EXPECTED_MS.projection)
const FIRST_OPEN_FIRST_HISTORY_BUDGET_MS = ciTimeBudget(EXPECTED_MS.firstOpenFirstHistory)
const REOPEN_FIRST_HISTORY_BUDGET_MS = ciTimeBudget(EXPECTED_MS.reopenFirstHistory)
/** Reviewed hosted limit: floor(450 × 1.25); calibration records the original reference. */
const FIRST_OPEN_AGENT_RESUME_BUDGET_MS = 562
const REOPEN_AGENT_RESUME_BUDGET_MS = ciTimeBudget(EXPECTED_MS.reopenAgentResume)
/** Standard two-CPU CI retry-heavy first-history median is 185.9 ms; 200 ms is the rounded expectation. */
const EXPECTED_RETRY_FIRST_HISTORY_CI_MS = 200
const RETRY_REOPEN_FIRST_HISTORY_BUDGET_MS = Math.ceil(EXPECTED_RETRY_FIRST_HISTORY_CI_MS * PERFORMANCE_BUDGET_HEADROOM)
/** Historical-reference retained heap before variance headroom. */
const EXPECTED_AGENT_RETAINED_HEAP_MB = 26.1
const AGENT_RETAINED_HEAP_BUDGET_MB = Math.ceil(
  EXPECTED_AGENT_RETAINED_HEAP_MB * PERFORMANCE_BUDGET_HEADROOM,
)

const WORKER = join(import.meta.dirname, '..', '.dsh-build', 'session-open', 'session-open.worker.js')
/**
 * Estimated storage wait of the phase endpoints, whose worker reports CPU time only for the whole run: open
 * acquires the write handle, reads and validates the stored log, and for first open publishes the migrated
 * generation; restore and projection run while that handle remains open and touch process memory only.
 * snapshotEvents() materialization sits outside every phase and its budget.
 */
const PHASE_IO_SHARE = { file: 0.1, memory: 0 } as const
/** User scenario of each access kind. */
const ACCESS_AFFECTS: Readonly<Record<SessionAccessKind, string>> = {
  'first-open': 'Opening a large Session for the first time after upgrading DSH.',
  'post-upgrade-reopen': 'Opening a large Session again in a new DSH process.',
}

/**
 * Describe one Session-open case.
 * @param access - Access kind and its label.
 * @param endpoint - Case suffix and what it measures.
 * @returns Case metadata for the scaled report.
 */
function openCase(access: AccessBenchmarkSpec, endpoint: { readonly suffix: string; readonly measures: string }): BenchmarkCase {
  return {
    id: `session-open/${access.accessKind}/${endpoint.suffix}`,
    measures: `${endpoint.measures} One 127,400-event Session, ${access.label}.`,
    affects: ACCESS_AFFECTS[access.accessKind],
  }
}

type WorkerRun = BuiltBenchmarkWorkerRun<SessionOpenWorkerReport>

function rounded(value: number): number {
  return Math.round(value * 10) / 10
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor(sorted.length / 2)] as number
}

function metric(
  reports: readonly SessionOpenWorkerReport[],
  read: (report: SessionOpenWorkerReport) => number,
): { readonly min: number; readonly median: number; readonly max: number; readonly samples: readonly number[] } {
  const samples = reports.map(read)
  return {
    min: rounded(Math.min(...samples)),
    median: rounded(median(samples)),
    max: rounded(Math.max(...samples)),
    samples: samples.map(rounded),
  }
}

function phaseMetric(
  reports: readonly SessionOpenWorkerReport[],
  key: keyof NonNullable<SessionOpenWorkerReport['phases']>,
): ReturnType<typeof metric> {
  return metric(reports, (report) => {
    if (report.phases === undefined) throw new Error(`${report.scenario} did not report phase timings`)
    return report.phases[key]
  })
}

function summarize(reports: readonly SessionOpenWorkerReport[]) {
  return {
    totalMs: metric(reports, report => report.totalMs),
    cpuUserMs: metric(reports, report => report.cpuUserMs),
    cpuSystemMs: metric(reports, report => report.cpuSystemMs),
    retainedHeapMb: metric(reports, report => report.retained.heapUsedMb),
    retainedExternalMb: metric(reports, report => report.retained.externalMb),
    retainedArrayBuffersMb: metric(reports, report => report.retained.arrayBuffersMb),
    retainedRssMb: metric(reports, report => report.retained.rssMb),
    peakRssMb: metric(reports, report => report.afterGc.peakRssMb),
  }
}

function summarizePhases(reports: readonly SessionOpenWorkerReport[]) {
  return {
    ...summarize(reports),
    openMs: phaseMetric(reports, 'openMs'),
    sessionRestoreMs: phaseMetric(reports, 'sessionRestoreMs'),
    projectionMs: phaseMetric(reports, 'projectionMs'),
  }
}

function runWorker(
  root: string,
  scenario: SessionOpenBenchmarkScenario,
  heapLimitMb?: number,
  timeoutMs: number = WORKER_TIMEOUT_MS,
): Promise<WorkerRun> {
  return runBuiltBenchmarkWorker({
    worker: WORKER,
    args: [root, scenario],
    timeoutMs,
    exposeGc: true,
    ...(heapLimitMb === undefined ? {} : { heapLimitMb }),
  })
}

interface CurrentFormatSource {
  readonly currentPath: string
  readonly facts: SyntheticV0SessionWrite
}

async function prepareCurrentFormatSource(
  scratch: string,
  label: string,
  shape: SyntheticV0SessionShape,
): Promise<CurrentFormatSource> {
  const sourceRoot = join(scratch, `${label}-source`)
  const facts = await writeSyntheticReleasedV0Session(sourceRoot, shape)
  const templateRoot = join(scratch, `${label}-template`)
  await mkdir(join(templateRoot, SYNTHETIC_SESSION_DIRECTORY), { recursive: true })
  await copyFile(facts.path, join(templateRoot, SYNTHETIC_SESSION_DIRECTORY, SYNTHETIC_V0_FILENAME))
  requireReport(await runWorker(templateRoot, 'agent-resume', undefined, 120_000), 'agent-resume')
  return {
    currentPath: join(templateRoot, SYNTHETIC_SESSION_DIRECTORY, SYNTHETIC_CURRENT_FILENAME),
    facts,
  }
}

function requireReport(
  run: WorkerRun,
  scenario: SessionOpenBenchmarkScenario,
  heapLimitMb?: number,
): SessionOpenWorkerReport {
  if (run.report !== undefined) return run.report
  const stderrLines = run.stderr.trim().split('\n')
  const fatal = stderrLines.filter(line => /FATAL ERROR|heap limit|out of memory/i.test(line))
  const context = stderrLines.length <= 20
    ? stderrLines
    : [...stderrLines.slice(0, 10), '... stderr middle omitted ...', ...stderrLines.slice(-10)]
  const detail = (fatal.length > 0 ? fatal : context).join('\n')
  const limit = heapLimitMb === undefined ? 'normal heap' : `${String(heapLimitMb)} MB old space`
  throw new Error(
    `${scenario} failed under ${limit}: exit=${String(run.exitCode)}, signal=${String(run.signal)}, `
    + `timedOut=${String(run.timedOut)}\n${detail}`,
  )
}

/** Owns deterministic first-open/reopen sources and private roots created for one benchmark file. */
class SessionOpenBenchmarkSuite {
  private legacySourcePath = ''
  private currentSourcePath = ''
  private scratch = ''
  private facts: SyntheticV0SessionWrite | undefined
  private rootIndex = 0

  async prepare(): Promise<void> {
    this.scratch = await mkdtemp(join(tmpdir(), 'dsh-session-open-bench-'))
    this.facts = await writeSyntheticReleasedV0Session(join(this.scratch, 'source'), SHAPE)
    this.legacySourcePath = this.facts.path
    // Produce one real post-upgrade directory outside every measured interval.
    const templateRoot = await this.createRoot('first-open', 'post-upgrade-template')
    requireReport(await runWorker(templateRoot, 'agent-resume'), 'agent-resume')
    this.currentSourcePath = join(
      templateRoot,
      SYNTHETIC_SESSION_DIRECTORY,
      SYNTHETIC_CURRENT_FILENAME,
    )
  }

  async dispose(): Promise<void> {
    await rm(this.scratch, { recursive: true, force: true })
  }

  workload(accessKind: SessionAccessKind) {
    if (this.facts === undefined) throw new Error('Session opening benchmark source is not prepared')
    return {
      accessKind,
      sourceGeneration: SOURCE_GENERATION_BY_ACCESS[accessKind],
      logicalInputEvents: this.facts.events,
      legacyInputRows: this.facts.rows,
      legacyInputFrames: this.facts.frames,
      legacyInputLogicalBytes: this.facts.logicalBytes,
      legacyInputCompressedBytes: this.facts.compressedBytes,
    }
  }

  async sample(
    accessKind: SessionAccessKind,
    endpoint: SessionBenchmarkEndpoint,
  ): Promise<SessionOpenWorkerReport[]> {
    const reports: SessionOpenWorkerReport[] = []
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      reports.push(await this.run(accessKind, endpoint))
    }
    return reports
  }

  async run(
    accessKind: SessionAccessKind,
    endpoint: SessionBenchmarkEndpoint,
    heapLimitMb?: number,
  ): Promise<SessionOpenWorkerReport> {
    const scenario = this.workerScenario(accessKind, endpoint)
    const root = await this.createRoot(
      accessKind,
      `${accessKind}-${endpoint}-${String(this.rootIndex++)}`,
    )
    const report = requireReport(await runWorker(root, scenario, heapLimitMb), scenario, heapLimitMb)
    return report
  }

  private workerScenario(
    accessKind: SessionAccessKind,
    endpoint: SessionBenchmarkEndpoint,
  ): SessionOpenBenchmarkScenario {
    if (endpoint !== 'phases') return endpoint
    return accessKind === 'first-open' ? 'phase-migrate' : 'phase-steady'
  }

  private async createRoot(accessKind: SessionAccessKind, label: string): Promise<string> {
    const root = join(this.scratch, label)
    const directory = join(root, SYNTHETIC_SESSION_DIRECTORY)
    await mkdir(directory, { recursive: true })
    await copyFile(this.legacySourcePath, join(directory, SYNTHETIC_V0_FILENAME))
    if (accessKind === 'post-upgrade-reopen') {
      if (this.currentSourcePath === '') throw new Error('current V2 benchmark source is not prepared')
      // Released generations remain adjacent after migration, so V2 samples retain their V0 predecessor.
      await copyFile(this.currentSourcePath, join(directory, SYNTHETIC_CURRENT_FILENAME))
    }
    return root
  }
}

interface AccessBenchmarkSpec {
  readonly accessKind: SessionAccessKind
  readonly label: string
  readonly openBudgetMs: number
  readonly firstHistoryBudgetMs: number
  readonly agentResumeBudgetMs: number
}

const ACCESS_BENCHMARKS: readonly AccessBenchmarkSpec[] = [
  {
    accessKind: 'first-open',
    label: 'first open from released V0',
    openBudgetMs: MIGRATION_OPEN_BUDGET_MS,
    firstHistoryBudgetMs: FIRST_OPEN_FIRST_HISTORY_BUDGET_MS,
    agentResumeBudgetMs: FIRST_OPEN_AGENT_RESUME_BUDGET_MS,
  },
  {
    accessKind: 'post-upgrade-reopen',
    label: 'fresh-process reopen after upgrade',
    openBudgetMs: REOPEN_OPEN_BUDGET_MS,
    firstHistoryBudgetMs: REOPEN_FIRST_HISTORY_BUDGET_MS,
    agentResumeBudgetMs: REOPEN_AGENT_RESUME_BUDGET_MS,
  },
]

function expectOpenWithinBudget(value: number, budget: number): void {
  expect(value).toBeLessThanOrEqual(budget)
}

describe('standard hosted reopen calibration', () => {
  it('accepts the recorded two-CPU samples that exceed the historical budget', () => {
    const recordedMedian = median([49.2, 47.4, 49.1, 48.6, 48.1])

    expect(recordedMedian).toBe(48.6)
    expect(() => expectOpenWithinBudget(recordedMedian, ciTimeBudget(12))).toThrow()
    expectOpenWithinBudget(recordedMedian, REOPEN_OPEN_BUDGET_MS)
    expect(REOPEN_OPEN_BUDGET_MS).toBe(63)
  })

  it('rejects synthetic reopen and multi-second first-open regressions', () => {
    const regressionMedian = median([74, 75, 76, 75, 74])
    expect(() => expectOpenWithinBudget(regressionMedian, REOPEN_OPEN_BUDGET_MS)).toThrow()
    expect(MIGRATION_OPEN_BUDGET_MS).toBe(550)
    expect(() => expectOpenWithinBudget(4_000, MIGRATION_OPEN_BUDGET_MS)).toThrow()
  })
})

describe('standard hosted first-open Agent-resume calibration', () => {
  it('accepts recorded hosted samples while rejecting a material regression', () => {
    const recordedMedian = median([454.2, 454.8, 455.4, 457.8, 459.8])

    expect(recordedMedian).toBe(455.4)
    expect(() => expectOpenWithinBudget(recordedMedian, 450)).toThrow()
    expectOpenWithinBudget(recordedMedian, FIRST_OPEN_AGENT_RESUME_BUDGET_MS)
    expect(() => expectOpenWithinBudget(600, FIRST_OPEN_AGENT_RESUME_BUDGET_MS)).toThrow()
  })
})

describe('Session opening benchmark prerequisites', () => {
  it('retains the exception headline and bounded stderr tail when a worker fails', () => {
    const headline = 'SessionFormatUnsupportedError: source chronology cannot be migrated'
    const stderr = [headline, ...Array.from({ length: 30 }, (_, index) => 'stack frame ' + String(index)), 'Node.js test'].join('\n')
    const run: WorkerRun = { report: undefined, exitCode: 1, signal: null, timedOut: false, stderr }
    expect(() => requireReport(run, 'agent-resume')).toThrow(headline)
    expect(() => requireReport(run, 'agent-resume')).toThrow('Node.js test')
    expect(() => requireReport(run, 'agent-resume')).not.toThrow('stack frame 15')
    expect(() => requireReport({ ...run, stderr: 'FATAL ERROR: heap limit' }, 'agent-resume', 128))
      .toThrow('128 MB old space')
  })

  it('migrates the generated workload and reopens its successor without changing V0', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-session-bench-fixture-'))
    const contexts: Context[] = []
    const mount = async () => {
      const ctx = new Context()
      contexts.push(ctx)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
      return ctx
    }
    try {
      const facts = await writeSyntheticReleasedV0Session(root, { turns: 2, textDeltas: 12 })
      expect({ events: facts.events, rows: facts.rows, frames: facts.frames }).toEqual({ events: 54, rows: 28, frames: 29 })
      const original = await readFile(facts.path)
      const directory = join(root, SYNTHETIC_SESSION_DIRECTORY)
      const replayCtx = await mount()
      const read = await replayCtx.sessionPersistence.open(brandString<SessionId>(SYNTHETIC_SESSION_ID), 'read')
      const initial = await read.read()
      const session = replaySessionFixture(replayCtx, {
        id: read.header.id, events: initial.events, header: read.header, inheritedEventCount: read.inheritedEventCount, eventState: initial.eventState,
      })
      expect(read.header.version).toBe(SESSION_FORMAT_VERSION)
      expect(initial.events.filter(event => event.type === 'system/message')).toHaveLength(1)
      expect(session.deriveMessages().map(({ id, role, content }) => ({ id, role, content }))).toEqual(
        [1, 2].flatMap(turn => [
          { id: 'user-' + String(turn), role: 'user', content: [{ type: 'text', text: 'prompt ' + String(turn) }] },
          { id: 'assistant-' + String(turn), role: 'assistant', content: [
            { type: 'reasoning', text: 'r0 r1 r2 ' },
            { type: 'text', text: Array.from({ length: 12 }, (_, index) => 'w' + String(index) + ' ').join('') },
          ] },
        ]),
      )
      await read.close()
      expect(await readdir(directory)).toEqual([SYNTHETIC_V0_FILENAME])
      const writer = await replayCtx.sessionPersistence.open(brandString<SessionId>(SYNTHETIC_SESSION_ID), 'write')
      expect((await writer.read()).events).toEqual(initial.events)
      await writer.close()
      expect(await readdir(directory)).toContain(SYNTHETIC_CURRENT_FILENAME)
      const reopened = await (await mount()).sessionPersistence.open(brandString<SessionId>(SYNTHETIC_SESSION_ID), 'read')
      expect((await reopened.read()).events).toEqual(initial.events)
      await reopened.close()
      expect(await readFile(facts.path)).toEqual(original)
    } finally {
      try {
        for (const ctx of contexts.reverse()) await ctx.fiber.dispose()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  it('reopens the generated retry workload as current history', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-session-retry-bench-fixture-'))
    const ctx = new Context()
    try {
      const facts = await writeSyntheticRetrySession(root, { turns: 2, retriesPerTurn: 3 })
      expect({ events: facts.events, retryEvents: facts.retryEvents, frames: facts.frames }).toEqual({ events: 33, retryEvents: 12, frames: 17 })
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
      const read = await ctx.sessionPersistence.open(brandString<SessionId>(SYNTHETIC_SESSION_ID), 'read')
      const { events, eventState } = await read.read()
      await read.close()
      expect(events.filter(event => event.type === 'llm/retry-started')).toHaveLength(6)
      const session = replaySessionFixture(ctx, {
        id: read.header.id, events, header: read.header, inheritedEventCount: read.inheritedEventCount, eventState,
      })
      expect(session.deriveMessages().map(({ role, content }) => ({ role, content }))).toEqual([
        { role: 'system', content: [{ type: 'text', text: 'Synthetic system prompt.' }] },
        ...[1, 2].flatMap(turn => [
          { role: 'user', content: [{ type: 'text', text: `Synthetic prompt ${String(turn)}.` }] },
          { role: 'assistant', content: [{ type: 'text', text: `Synthetic reply ${String(turn)} after its retries.` }] },
        ]),
      ])
    } finally {
      try {
        await ctx.fiber.dispose()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })
})

describe('opening a large Session for first open and post-upgrade reopen', () => {
  const suite = new SessionOpenBenchmarkSuite()

  beforeAll(async () => { await suite.prepare() })
  afterAll(async () => { await suite.dispose() })

  for (const access of ACCESS_BENCHMARKS) {
    describe(access.label, () => {
      it('profiles open, restore, and projection phases under normal heap', async () => {
        const result = summarizePhases(await suite.sample(access.accessKind, 'phases'))
        console.log(JSON.stringify({
          benchmark: `session-open/${access.accessKind}/phases`,
          ...suite.workload(access.accessKind),
          result,
          budgetsMs: {
            open: access.openBudgetMs,
            sessionRestore: SESSION_RESTORE_BUDGET_MS,
            projection: PROJECTION_BUDGET_MS,
          },
        }))
        recordTimings(openCase(access, { suffix: 'phases', measures: 'Session data open, Session restore, and projection phases.' }), {
          openMs: { ms: result.openMs.median, ioShare: PHASE_IO_SHARE.file },
          sessionRestoreMs: { ms: result.sessionRestoreMs.median, ioShare: PHASE_IO_SHARE.memory },
          projectionMs: { ms: result.projectionMs.median, ioShare: PHASE_IO_SHARE.memory },
        }, { openMs: access.openBudgetMs, sessionRestoreMs: SESSION_RESTORE_BUDGET_MS, projectionMs: PROJECTION_BUDGET_MS })
        expectOpenWithinBudget(result.openMs.median, access.openBudgetMs)
        expect(result.sessionRestoreMs.median).toBeLessThanOrEqual(SESSION_RESTORE_BUDGET_MS)
        expect(result.projectionMs.median).toBeLessThanOrEqual(PROJECTION_BUDGET_MS)
      })

      it(`completes all opening phases under a ${String(CONSTRAINED_HEAP_MB)} MB old-space limit`, async () => {
        const report = await suite.run(access.accessKind, 'phases', CONSTRAINED_HEAP_MB)
        console.log(JSON.stringify({
          benchmark: `session-open/${access.accessKind}/phases-constrained`,
          ...suite.workload(access.accessKind),
          heapLimitMb: CONSTRAINED_HEAP_MB,
          report,
        }))
      })

      it(`produces first Host history within ${String(access.firstHistoryBudgetMs)} ms`, async () => {
        const result = summarize(await suite.sample(access.accessKind, 'first-history'))
        console.log(JSON.stringify({
          benchmark: `session-open/${access.accessKind}/first-history`,
          ...suite.workload(access.accessKind),
          result,
          budgetMs: access.firstHistoryBudgetMs,
        }))
        recordTimings(openCase(access, { suffix: 'first-history', measures: 'Host delivery of the first history snapshot.' }),
          { totalMs: { ms: result.totalMs.median, cpuMs: result.cpuUserMs.median + result.cpuSystemMs.median } },
          { totalMs: access.firstHistoryBudgetMs })
        expect(result.totalMs.median).toBeLessThanOrEqual(access.firstHistoryBudgetMs)
      })

      it(`produces first Host history under a ${String(CONSTRAINED_HEAP_MB)} MB old-space limit`, async () => {
        const report = await suite.run(access.accessKind, 'first-history', CONSTRAINED_HEAP_MB)
        console.log(JSON.stringify({
          benchmark: `session-open/${access.accessKind}/first-history-constrained`,
          ...suite.workload(access.accessKind),
          heapLimitMb: CONSTRAINED_HEAP_MB,
          report,
        }))
      })

      it(`resumes a cold Agent within ${String(access.agentResumeBudgetMs)} ms`, async () => {
        const result = summarize(await suite.sample(access.accessKind, 'agent-resume'))
        console.log(JSON.stringify({
          benchmark: `session-open/${access.accessKind}/agent-resume`,
          ...suite.workload(access.accessKind),
          result,
          budgetMs: access.agentResumeBudgetMs,
          retainedHeapBudgetMb: AGENT_RETAINED_HEAP_BUDGET_MB,
        }))
        recordTimings(openCase(access, { suffix: 'agent-resume', measures: 'Cold Agent resume until the resumed Agent handle returns.' }),
          { totalMs: { ms: result.totalMs.median, cpuMs: result.cpuUserMs.median + result.cpuSystemMs.median } },
          { totalMs: access.agentResumeBudgetMs })
        expect(result.totalMs.median).toBeLessThanOrEqual(access.agentResumeBudgetMs)
        expect(result.retainedHeapMb.median).toBeLessThanOrEqual(AGENT_RETAINED_HEAP_BUDGET_MB)
      })

      it(`resumes a cold Agent under a ${String(CONSTRAINED_HEAP_MB)} MB old-space limit`, async () => {
        const report = await suite.run(access.accessKind, 'agent-resume', CONSTRAINED_HEAP_MB)
        console.log(JSON.stringify({
          benchmark: `session-open/${access.accessKind}/agent-resume-constrained`,
          ...suite.workload(access.accessKind),
          heapLimitMb: CONSTRAINED_HEAP_MB,
          report,
        }))
      })
    })
  }
})

describe('opening a retry-heavy Session in a new process', () => {
  let scratch = ''
  let facts: SyntheticRetrySessionWrite | undefined

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'dsh-session-retry-bench-'))
    facts = await writeSyntheticRetrySession(join(scratch, 'source'), RETRY_SHAPE)
  })
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }) })

  it(`produces first Host history within ${String(RETRY_REOPEN_FIRST_HISTORY_BUDGET_MS)} ms`, async () => {
    if (facts === undefined) throw new Error('retry-heavy Session source is not prepared')
    const reports: SessionOpenWorkerReport[] = []
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const root = join(scratch, `first-history-${String(attempt)}`)
      await mkdir(join(root, SYNTHETIC_SESSION_DIRECTORY), { recursive: true })
      await copyFile(facts.path, join(root, SYNTHETIC_SESSION_DIRECTORY, SYNTHETIC_CURRENT_FILENAME))
      reports.push(requireReport(await runWorker(root, 'first-history'), 'first-history'))
    }
    const result = summarize(reports)
    const { events, retryEvents, frames, logicalBytes, compressedBytes } = facts
    console.log(JSON.stringify({
      benchmark: 'session-open/retry-heavy-reopen/first-history',
      sourceGeneration: SYNTHETIC_CURRENT_GENERATION,
      events, retryEvents, frames, logicalBytes, compressedBytes,
      result,
      budgetMs: RETRY_REOPEN_FIRST_HISTORY_BUDGET_MS,
    }))
    recordTimings({
      id: 'session-open/retry-heavy-reopen/first-history',
      measures: `Host delivery of the first history snapshot. One ${events.toLocaleString('en-US')}-event current-generation Session with ${retryEvents.toLocaleString('en-US')} retry events.`,
      affects: 'Opening a Session that retried a failing model request for a long time.',
    }, { totalMs: { ms: result.totalMs.median, cpuMs: result.cpuUserMs.median + result.cpuSystemMs.median } },
    { totalMs: RETRY_REOPEN_FIRST_HISTORY_BUDGET_MS })
    expect(result.totalMs.median).toBeLessThanOrEqual(RETRY_REOPEN_FIRST_HISTORY_BUDGET_MS)
  })
})

describe('first history of a Session with large event payloads', () => {
  let scratch = ''
  let facts: SyntheticV0SessionWrite | undefined
  let sample = 0

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'dsh-session-large-event-bench-'))
    facts = await writeSyntheticReleasedV0Session(join(scratch, 'source'), LARGE_EVENT_SHAPE)
  })
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }) })

  it('delivers and encodes the first history under a constrained heap', async () => {
    if (facts === undefined) throw new Error('large-event Session source is not prepared')
    const root = join(scratch, `sample-${String(sample++)}`)
    await mkdir(join(root, SYNTHETIC_SESSION_DIRECTORY), { recursive: true })
    await copyFile(facts.path, join(root, SYNTHETIC_SESSION_DIRECTORY, SYNTHETIC_V0_FILENAME))
    const report = requireReport(
      await runWorker(root, 'first-history-encoded', CONSTRAINED_HEAP_MB),
      'first-history-encoded',
      CONSTRAINED_HEAP_MB,
    )
    if (report.encodedBytes === undefined) throw new Error('first-history-encoded did not report its encoded snapshot size')
    console.log(JSON.stringify({
      benchmark: LARGE_EVENT_CASE.id,
      workload: {
        ...LARGE_EVENT_SHAPE,
        events: facts.events,
        logicalBytes: facts.logicalBytes,
        compressedBytes: facts.compressedBytes,
      },
      heapLimitMb: CONSTRAINED_HEAP_MB,
      report,
    }))
    recordTimings(LARGE_EVENT_CASE, {
      totalMs: { ms: report.totalMs, cpuMs: report.cpuUserMs + report.cpuSystemMs },
    })
    recordPeakMemory(LARGE_EVENT_CASE, { peakRssMb: report.afterGc.peakRssMb })
    expect(report.encodedBytes).toBeGreaterThan(0)
  })
})

describe('large-history memory gates', () => {
  let scratch = ''
  let smallSource: CurrentFormatSource | undefined
  let largeSource: CurrentFormatSource | undefined
  let sample = 0

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'dsh-session-history-pages-bench-'))
    smallSource = await prepareCurrentFormatSource(scratch, 'history-pages-small', LARGE_EVENT_SHAPE)
    largeSource = await prepareCurrentFormatSource(scratch, 'history-pages-large', HISTORY_PAGES_SHAPE)
  }, 180_000)
  afterAll(async () => { await rm(scratch, { recursive: true, force: true }) })

  async function copyCurrent(current: CurrentFormatSource): Promise<string> {
    const root = join(scratch, `sample-${String(sample++)}`)
    await mkdir(join(root, SYNTHETIC_SESSION_DIRECTORY), { recursive: true })
    await copyFile(current.currentPath, join(root, SYNTHETIC_SESSION_DIRECTORY, SYNTHETIC_CURRENT_FILENAME))
    return root
  }

  it('walks every history page under a constrained heap without retained growth', async () => {
    if (smallSource === undefined || largeSource === undefined) {
      throw new Error('large-event current-format Session sources are not prepared')
    }
    const smallReport = requireReport(
      await runWorker(await copyCurrent(smallSource), 'history-pages', CONSTRAINED_HEAP_MB, 120_000),
      'history-pages',
      CONSTRAINED_HEAP_MB,
    )
    const largeReport = requireReport(
      await runWorker(await copyCurrent(largeSource), 'history-pages', CONSTRAINED_HEAP_MB, 120_000),
      'history-pages',
      CONSTRAINED_HEAP_MB,
    )
    if (smallReport.pages === undefined || smallReport.records === undefined) {
      throw new Error('small history-pages run did not report page and record counts')
    }
    if (largeReport.pages === undefined || largeReport.records === undefined) {
      throw new Error('history-pages did not report page and record counts')
    }
    console.log(JSON.stringify({
      benchmark: HISTORY_PAGES_CASE.id,
      small: {
        workload: {
          ...LARGE_EVENT_SHAPE,
          events: smallSource.facts.events,
          logicalBytes: smallSource.facts.logicalBytes,
          compressedBytes: smallSource.facts.compressedBytes,
        },
        heapLimitMb: CONSTRAINED_HEAP_MB,
        report: smallReport,
      },
      large: {
        workload: {
          ...HISTORY_PAGES_SHAPE,
          events: largeSource.facts.events,
          logicalBytes: largeSource.facts.logicalBytes,
          compressedBytes: largeSource.facts.compressedBytes,
        },
        heapLimitMb: CONSTRAINED_HEAP_MB,
        report: largeReport,
      },
      retainedHeapGrowthLimitMb: RETAINED_HEAP_GROWTH_LIMIT_MB,
    }))
    recordPeakMemory(HISTORY_PAGES_CASE, { peakRssMb: largeReport.afterGc.peakRssMb })
    expect(smallReport.pages).toBeGreaterThan(1)
    expect(smallReport.records).toBeGreaterThan(0)
    expect(largeReport.pages).toBeGreaterThan(1)
    expect(largeReport.records).toBeGreaterThan(smallReport.records)
    expect(largeReport.retained.heapUsedMb - smallReport.retained.heapUsedMb)
      .toBeLessThanOrEqual(RETAINED_HEAP_GROWTH_LIMIT_MB)
  })

  it('releases retired surface bodies so retained heap stays flat as history grows', async () => {
    if (smallSource === undefined || largeSource === undefined) {
      throw new Error('large-event current-format Session sources are not prepared')
    }
    const smallReport = requireReport(
      await runWorker(await copyCurrent(smallSource), 'surface-release'),
      'surface-release',
    )
    const largeReport = requireReport(
      await runWorker(await copyCurrent(largeSource), 'surface-release'),
      'surface-release',
    )
    const retainReport = requireReport(
      await runWorker(await copyCurrent(largeSource), 'surface-retain'),
      'surface-retain',
    )
    console.log(JSON.stringify({
      benchmark: HISTORY_RELEASE_CASE.id,
      small: {
        workload: {
          ...LARGE_EVENT_SHAPE,
          events: smallSource.facts.events,
          logicalBytes: smallSource.facts.logicalBytes,
          compressedBytes: smallSource.facts.compressedBytes,
        },
        report: smallReport,
      },
      large: {
        workload: {
          ...HISTORY_PAGES_SHAPE,
          events: largeSource.facts.events,
          logicalBytes: largeSource.facts.logicalBytes,
          compressedBytes: largeSource.facts.compressedBytes,
        },
        report: largeReport,
      },
      retain: {
        workload: {
          ...HISTORY_PAGES_SHAPE,
          events: largeSource.facts.events,
          logicalBytes: largeSource.facts.logicalBytes,
          compressedBytes: largeSource.facts.compressedBytes,
        },
        report: retainReport,
      },
      retainedHeapGrowthLimitMb: RETAINED_HEAP_GROWTH_LIMIT_MB,
      surfaceReleaseMinSavingMb: SURFACE_RELEASE_MIN_SAVING_MB,
    }))
    recordPeakMemory(HISTORY_RELEASE_CASE, { peakRssMb: largeReport.afterGc.peakRssMb })
    expect(smallReport.released).toBe(true)
    expect(largeReport.released).toBe(true)
    expect(retainReport.released).toBe(false)
    expect(largeReport.retained.heapUsedMb - smallReport.retained.heapUsedMb)
      .toBeLessThanOrEqual(RETAINED_HEAP_GROWTH_LIMIT_MB)
    expect(retainReport.retained.heapUsedMb - largeReport.retained.heapUsedMb)
      .toBeGreaterThan(SURFACE_RELEASE_MIN_SAVING_MB)
  })

  it('fails the complete-log path under the same heap limit', async () => {
    if (largeSource === undefined) throw new Error('large-event current-format Session source is not prepared')
    const run = await runWorker(await copyCurrent(largeSource), 'history-complete', CONSTRAINED_HEAP_MB)
    const fatal = run.stderr.split('\n').filter(line => /FATAL ERROR|heap limit|out of memory/i.test(line))
    console.log(JSON.stringify({
      benchmark: 'session-open/large-event/all-history-pages/complete-history-control',
      workload: {
        ...HISTORY_PAGES_SHAPE,
        events: largeSource.facts.events,
        logicalBytes: largeSource.facts.logicalBytes,
        compressedBytes: largeSource.facts.compressedBytes,
      },
      heapLimitMb: CONSTRAINED_HEAP_MB,
      exitCode: run.exitCode,
      signal: run.signal,
      timedOut: run.timedOut,
      fatal,
    }))
    expect(run.timedOut).toBe(false)
    expect(run.report).toBeUndefined()
    expect(run.exitCode).not.toBe(0)
    expect(fatal.length).toBeGreaterThan(0)
  })

  it('delivers the first history of a large Session under the constrained heap', async () => {
    if (smallSource === undefined || largeSource === undefined) throw new Error('large-event current-format Session sources are not prepared')
    const reports = new Map<string, SessionOpenWorkerReport>()
    for (const [label, source, scenario] of [
      ['small', smallSource, 'first-history'],
      ['large', largeSource, 'first-history'],
      ['small-encoded', smallSource, 'first-history-encoded'],
      ['large-encoded', largeSource, 'first-history-encoded'],
    ] as const) {
      const report = requireReport(
        await runWorker(await copyCurrent(source), scenario, CONSTRAINED_HEAP_MB, 120_000),
        scenario,
        CONSTRAINED_HEAP_MB,
      )
      console.log(JSON.stringify({
        benchmark: `session-open/large-event/${scenario}`,
        label,
        workload: {
          ...(source === smallSource ? LARGE_EVENT_SHAPE : HISTORY_PAGES_SHAPE),
          events: source.facts.events,
          logicalBytes: source.facts.logicalBytes,
          compressedBytes: source.facts.compressedBytes,
        },
        heapLimitMb: CONSTRAINED_HEAP_MB,
        report,
      }))
      reports.set(label, report)
      expect(report.events).toBeGreaterThan(0)
    }
    const small = reports.get('small')
    const large = reports.get('large')
    const smallEncoded = reports.get('small-encoded')
    const largeEncoded = reports.get('large-encoded')
    if (small === undefined || large === undefined || smallEncoded === undefined || largeEncoded === undefined) {
      throw new Error('first-history memory runs did not all report')
    }
    expect(large.retained.heapUsedMb - small.retained.heapUsedMb)
      .toBeLessThanOrEqual(RETAINED_HEAP_GROWTH_LIMIT_MB)
    expect(largeEncoded.retained.heapUsedMb - smallEncoded.retained.heapUsedMb)
      .toBeLessThanOrEqual(RETAINED_HEAP_GROWTH_LIMIT_MB)
    for (const report of [small, large, smallEncoded, largeEncoded]) {
      expect(report.retained.heapUsedMb).toBeLessThanOrEqual(FIRST_HISTORY_RETAINED_HEAP_LIMIT_MB)
    }
    recordPeakMemory(FIRST_HISTORY_CASE, { peakRssMb: large.afterGc.peakRssMb })
    recordPeakMemory(FIRST_HISTORY_ENCODED_CASE, { peakRssMb: largeEncoded.afterGc.peakRssMb })
  })

  it('cold-opens and activates the large Session under the calibrated heap limit', async () => {
    if (largeSource === undefined) throw new Error('large-event current-format Session source is not prepared')
    for (const scenario of ['agent-resume', 'agent-resume-observed'] as const) {
      const report = requireReport(
        await runWorker(await copyCurrent(largeSource), scenario, COLD_OPEN_HEAP_MB, 120_000),
        scenario,
        COLD_OPEN_HEAP_MB,
      )
      console.log(JSON.stringify({
        benchmark: `${COLD_OPEN_CASE.id}/${scenario}`,
        workload: {
          ...HISTORY_PAGES_SHAPE,
          events: largeSource.facts.events,
          logicalBytes: largeSource.facts.logicalBytes,
          compressedBytes: largeSource.facts.compressedBytes,
        },
        heapLimitMb: COLD_OPEN_HEAP_MB,
        report,
      }))
      if (scenario === 'agent-resume-observed') recordPeakMemory(COLD_OPEN_CASE, { peakRssMb: report.afterGc.peakRssMb })
      expect(report.events).toBeGreaterThan(0)
    }
  })

  it('walks every history page of a compacted large Session under the constrained heap', async () => {
    if (largeSource === undefined) throw new Error('large-event current-format Session source is not prepared')
    const root = await copyCurrent(largeSource)
    const compacted = requireReport(await runWorker(root, 'surface-release', undefined, 120_000), 'surface-release')
    if (!compacted.released) throw new Error('compacted page-walk source was not released')
    const report = requireReport(
      await runWorker(root, 'history-pages', CONSTRAINED_HEAP_MB, 180_000),
      'history-pages',
      CONSTRAINED_HEAP_MB,
    )
    console.log(JSON.stringify({
      benchmark: COMPACTED_PAGES_CASE.id,
      workload: {
        ...HISTORY_PAGES_SHAPE,
        events: largeSource.facts.events,
        logicalBytes: largeSource.facts.logicalBytes,
        compressedBytes: largeSource.facts.compressedBytes,
      },
      heapLimitMb: CONSTRAINED_HEAP_MB,
      replacementEvents: compacted.events,
      report,
    }))
    recordPeakMemory(COMPACTED_PAGES_CASE, { peakRssMb: report.afterGc.peakRssMb })
    expect(report.pages).toBeGreaterThan(1)
    expect(report.records).toBe(compacted.events)
  })

  it('delivers the first history of a compacted large Session under the constrained heap', async () => {
    if (largeSource === undefined) throw new Error('large-event current-format Session source is not prepared')
    const root = await copyCurrent(largeSource)
    const compacted = requireReport(await runWorker(root, 'surface-release', undefined, 120_000), 'surface-release')
    if (!compacted.released) throw new Error('compacted first-history source was not released')
    for (const scenario of ['first-history', 'first-history-encoded'] as const) {
      const report = requireReport(
        await runWorker(root, scenario, CONSTRAINED_HEAP_MB, 180_000),
        scenario,
        CONSTRAINED_HEAP_MB,
      )
      console.log(JSON.stringify({
        benchmark: `session-open/large-event/${scenario}-compacted`,
        workload: {
          ...HISTORY_PAGES_SHAPE,
          events: largeSource.facts.events,
          logicalBytes: largeSource.facts.logicalBytes,
          compressedBytes: largeSource.facts.compressedBytes,
        },
        heapLimitMb: CONSTRAINED_HEAP_MB,
        replacementEvents: compacted.events,
        report,
      }))
      expect(report.events).toBeGreaterThan(0)
      expect(report.retained.heapUsedMb).toBeLessThanOrEqual(FIRST_HISTORY_RETAINED_HEAP_LIMIT_MB)
      if (scenario === 'first-history') recordPeakMemory(COMPACTED_FIRST_HISTORY_CASE, { peakRssMb: report.afterGc.peakRssMb })
    }
  })
})
