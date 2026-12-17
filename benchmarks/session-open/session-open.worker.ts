/** Isolated worker for cold Session phase, first-history, Agent-resume, and cold Web-style activation benchmarks. */

import { brandString } from '@deepseek-ai/dsh-brand'
import { performance } from 'node:perf_hooks'
import { scheduler } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore, { Session, SessionPreparation } from '@deepseek-ai/dsh-session-store'
import AgentRegistry, { type AgentHandle } from '@deepseek-ai/dsh-agent'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import type { SessionData } from '@deepseek-ai/dsh-session-data'
import type {
  SessionEventSearchPage,
  SessionEventSearchRequest,
  SessionSearchExecContext,
  SessionSearchHit,
  SessionSearchPage,
  SessionSearchRequest,
} from '@deepseek-ai/dsh-session-query'
import * as SessionStatsPlugin from '@deepseek-ai/dsh-session-stats'
import SessionTitleService from '@deepseek-ai/dsh-session-title'
import * as SessionTurnOutlinePlugin from '@deepseek-ai/dsh-session-turn-outline'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
// These Host-only adapters have no public Node export and are compiled into the benchmark worker.
import { HistoryController } from '../../packages/api/session-controller/src/history/controller.ts'
import { WebController } from '../../packages/api/session-controller/src/web/controller.ts'
import { assertBuiltBenchmarkRuntime } from '../support/built-worker.ts'
import { SYNTHETIC_SESSION_ID } from './session-open.constants.ts'

/** Worker scenario selected by the parent benchmark. */
export type SessionOpenBenchmarkScenario =
  | 'phase-migrate'
  | 'phase-steady'
  | 'first-history'
  | 'first-history-encoded'
  | 'agent-resume'
  | 'agent-resume-observed'
  | 'history-pages'
  | 'history-complete'
  | 'surface-release'
  | 'surface-retain'

/** One post-GC process memory observation. */
export interface BenchmarkMemorySnapshot {
  readonly heapUsedMb: number
  readonly externalMb: number
  readonly arrayBuffersMb: number
  readonly rssMb: number
  readonly peakRssMb: number
}

/** Memory retained by one benchmark endpoint relative to its initialized Host. */
export interface BenchmarkMemoryDelta {
  readonly heapUsedMb: number
  readonly externalMb: number
  readonly arrayBuffersMb: number
  readonly rssMb: number
}

/** Timings and memory emitted by one isolated scenario. */
export interface SessionOpenWorkerReport {
  readonly scenario: SessionOpenBenchmarkScenario
  readonly totalMs: number
  readonly phases?: {
    readonly openMs: number
    readonly sessionRestoreMs: number
    readonly projectionMs: number
  }
  readonly cpuUserMs: number
  readonly cpuSystemMs: number
  readonly events: number
  readonly pages?: number
  readonly records?: number
  readonly released?: boolean
  readonly encodedBytes?: number
  readonly beforeGc: BenchmarkMemorySnapshot
  readonly afterGc: BenchmarkMemorySnapshot
  readonly retained: BenchmarkMemoryDelta
}

class BenchmarkSessionQuery extends SessionQueryEngine {
  override searchSessions(
    _request: SessionSearchRequest,
    _exec?: SessionSearchExecContext,
  ): Promise<SessionSearchPage<SessionSearchHit>> {
    return Promise.reject(new Error('search is outside the Session opening benchmark'))
  }

  override searchEvents(
    _request: SessionEventSearchRequest,
    _exec?: SessionSearchExecContext,
  ): Promise<SessionEventSearchPage> {
    return Promise.reject(new Error('search is outside the Session opening benchmark'))
  }
}

function megabytes(bytes: number): number {
  return Math.round(bytes / 104_857.6) / 10
}

function memorySnapshot(): BenchmarkMemorySnapshot {
  const memory = process.memoryUsage()
  return {
    heapUsedMb: megabytes(memory.heapUsed),
    externalMb: megabytes(memory.external),
    arrayBuffersMb: megabytes(memory.arrayBuffers),
    rssMb: megabytes(memory.rss),
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 102.4) / 10,
  }
}

async function collectGarbage(): Promise<BenchmarkMemorySnapshot> {
  const gc = (globalThis as typeof globalThis & { gc?: () => void }).gc
  if (gc === undefined) throw new Error('Session opening benchmark requires --expose-gc')
  gc()
  await scheduler.yield()
  gc()
  return memorySnapshot()
}

function memoryDelta(
  before: BenchmarkMemorySnapshot,
  after: BenchmarkMemorySnapshot,
): BenchmarkMemoryDelta {
  return {
    heapUsedMb: Math.round((after.heapUsedMb - before.heapUsedMb) * 10) / 10,
    externalMb: Math.round((after.externalMb - before.externalMb) * 10) / 10,
    arrayBuffersMb: Math.round((after.arrayBuffersMb - before.arrayBuffersMb) * 10) / 10,
    rssMb: Math.round((after.rssMb - before.rssMb) * 10) / 10,
  }
}

async function installProjectionSet(ctx: Context): Promise<void> {
  // Mirrors projection owners mounted by the base and web-app bundles without timing profile boot.
  await ctx.sessionProjections.register(agentPresetProjectionDefinition)
  await ctx.plugin(SessionTitleService, {
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
    maxTitleBytes: 80,
  })
  await ctx.plugin(SessionStatsPlugin)
  await ctx.plugin(SessionTurnOutlinePlugin)
  await ctx.plugin(TokenMeter)
}

/** Owns one initialized Host and the live endpoint retained through its final GC sample. */
class SessionBenchmarkHost {
  private preparation: SessionPreparation | undefined
  private data: SessionData | undefined
  private agentHandle: AgentHandle | undefined
  private historyAbort: AbortController | undefined
  private historyIterator: AsyncIterator<unknown> | undefined
  private detachSession: (() => void) | undefined
  private retained: unknown

  private constructor(
    private readonly ctx: Context,
    private readonly scenario: SessionOpenBenchmarkScenario,
    private readonly history: WebController | undefined,
  ) {}

  static async create(root: string, scenario: SessionOpenBenchmarkScenario): Promise<SessionBenchmarkHost> {
    const ctx = new Context()
    const agentScenario = scenario === 'agent-resume' || scenario === 'agent-resume-observed'
    if (agentScenario) await mountAgentLoopTestDependencies(ctx)
    else {
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(AgentRegistry)
      await ctx.plugin(SessionStore)
    }
    await installProjectionSet(ctx)
    await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
    let history: WebController | undefined
    if (scenario === 'first-history' || scenario === 'first-history-encoded') {
      new BenchmarkSessionQuery(ctx)
      history = new WebController(ctx, new HistoryController(ctx), (observation) => {
        // First-history ends at snapshot delivery; Agent-resume owns live activation and retention.
        observation[Symbol.dispose]()
      })
    } else if (scenario === 'history-pages' || scenario === 'history-complete' || scenario === 'agent-resume-observed') {
      new BenchmarkSessionQuery(ctx)
    }
    if (agentScenario) await ctx.plugin(AgentLoop, {})
    return new SessionBenchmarkHost(ctx, scenario, history)
  }

  async measure(): Promise<SessionOpenWorkerReport> {
    const beforeGc = await collectGarbage()
    const started = performance.now()
    const cpuStarted = process.cpuUsage()
    const measured = await this.runScenario()
    const totalMs = performance.now() - started
    const cpu = process.cpuUsage(cpuStarted)
    if (this.retained === undefined) throw new Error(`${this.scenario} did not retain its measured endpoint`)
    const afterGc = await collectGarbage()
    return {
      scenario: this.scenario,
      totalMs,
      ...measured.phases === undefined ? {} : { phases: measured.phases },
      ...measured.encodedBytes === undefined ? {} : { encodedBytes: measured.encodedBytes },
      ...measured.pages === undefined ? {} : { pages: measured.pages },
      ...measured.records === undefined ? {} : { records: measured.records },
      ...measured.released === undefined ? {} : { released: measured.released },
      cpuUserMs: cpu.user / 1_000,
      cpuSystemMs: cpu.system / 1_000,
      events: measured.events,
      beforeGc,
      afterGc,
      retained: memoryDelta(beforeGc, afterGc),
    }
  }

  async dispose(): Promise<void> {
    this.historyAbort?.abort(new Error('Session opening benchmark complete'))
    await this.historyIterator?.return?.()
    await this.agentHandle?.dispose()
    this.detachSession?.()
    await this.data?.close()
    this.preparation?.[Symbol.dispose]()
    this.retained = undefined
    await this.ctx.fiber.dispose()
  }

  private runScenario(): Promise<{
    readonly events: number
    readonly phases?: SessionOpenWorkerReport['phases']
    readonly encodedBytes?: number
    readonly pages?: number
    readonly records?: number
    readonly released?: boolean
  }> {
    switch (this.scenario) {
      case 'phase-migrate':
      case 'phase-steady':
        return this.measurePhases()
      case 'first-history':
      case 'first-history-encoded':
        return this.measureFirstHistory()
      case 'agent-resume':
        return this.measureAgentResume()
      case 'agent-resume-observed':
        return this.measureAgentResumeObserved()
      case 'history-pages':
        return this.measureHistoryPages()
      case 'history-complete':
        return this.measureCompleteHistory()
      case 'surface-release':
        return this.measureSurfaceRelease(false)
      case 'surface-retain':
        return this.measureSurfaceRelease(true)
    }
  }

  private async measurePhases(): Promise<{
    readonly events: number
    readonly phases: NonNullable<SessionOpenWorkerReport['phases']>
  }> {
    let phaseStarted = performance.now()
    const data = await this.ctx.sessionData.open(brandString<SessionId>(SYNTHETIC_SESSION_ID), { mode: 'write' })
    this.data = data
    const openMs = performance.now() - phaseStarted
    const seed = data.snapshotEvents()
    phaseStarted = performance.now()
    const preparation = SessionPreparation.create(Session.fromData(data, { mode: 'restore' }))
    this.preparation = preparation
    const sessionRestoreMs = performance.now() - phaseStarted
    phaseStarted = performance.now()
    const projection = this.ctx.sessionProjections.getProjections(preparation.session)
    const projectionMs = performance.now() - phaseStarted
    this.retained = { preparation, projection, seed }
    return {
      events: preparation.session.seq,
      phases: { openMs, sessionRestoreMs, projectionMs },
    }
  }

  private async measureFirstHistory(): Promise<{ readonly events: number; readonly encodedBytes?: number }> {
    const abort = new AbortController()
    this.historyAbort = abort
    const history = this.history
    if (history === undefined) throw new Error('first-history benchmark did not initialize its controller')
    const iterator = history.follow({
      address: { kind: 'session', sessionId: brandString<SessionId>(SYNTHETIC_SESSION_ID) },
    }, abort.signal)[Symbol.asyncIterator]()
    this.historyIterator = iterator as AsyncIterator<unknown>
    const first = await iterator.next()
    if (first.done || first.value.type !== 'snapshot') {
      throw new Error('Session history did not produce an opening snapshot')
    }
    if (this.scenario !== 'first-history-encoded') {
      this.retained = { history, iterator, first }
      return { events: first.value.records.length }
    }
    const encoded = JSON.stringify(first.value)
    this.retained = { history, iterator, first, encoded }
    return { events: first.value.records.length, encodedBytes: Buffer.byteLength(encoded, 'utf8') }
  }

  private async measureAgentResume(): Promise<{ readonly events: number }> {
    const handle = await this.ctx.agents.resume({
      resumeSessionId: brandString<SessionId>(SYNTHETIC_SESSION_ID),
      agentOptions: { provider: 'bench', model: 'bench' },
    })
    this.agentHandle = handle
    this.retained = handle
    return { events: handle.agent.session.seq }
  }

  private async measureAgentResumeObserved(): Promise<{ readonly events: number }> {
    const observation = await this.ctx.sessionQuery.observeSession(
      brandString<SessionId>(SYNTHETIC_SESSION_ID),
      { projectionMode: 'all' },
    )
    try {
      const handle = await this.ctx.agents.resume({
        resumeSessionId: brandString<SessionId>(SYNTHETIC_SESSION_ID),
        agentOptions: { provider: 'bench', model: 'bench' },
      })
      this.agentHandle = handle
      this.retained = handle
      return { events: handle.agent.session.seq }
    } finally {
      observation[Symbol.dispose]()
    }
  }

  private async measureHistoryPages(): Promise<{
    readonly events: number
    readonly pages: number
    readonly records: number
  }> {
    const abort = new AbortController()
    this.historyAbort = abort
    const history = new HistoryController(this.ctx)
    let beforeSeq: number | undefined
    let pages = 0
    let records = 0
    for (;;) {
      const page = await history.events({
        address: { kind: 'session', sessionId: brandString<SessionId>(SYNTHETIC_SESSION_ID) },
        maxMessages: 500,
        turnWindow: { minMessages: 50, minTurns: 2 },
        ...beforeSeq === undefined ? {} : { beforeSeq },
      }, abort.signal)
      pages += 1
      records += page.records.length
      if (!page.hasMore || page.records.length === 0) break
      const first = page.records[0]
      if (first === undefined) break
      beforeSeq = first.event.seq
    }
    this.retained = { history, pages, records }
    return { events: records, pages, records }
  }

  private async measureCompleteHistory(): Promise<{ readonly events: number }> {
    const abort = new AbortController()
    this.historyAbort = abort
    const observation = await this.ctx.sessionQuery.observeSession(
      brandString<SessionId>(SYNTHETIC_SESSION_ID),
      { projectionMode: 'none', signal: abort.signal },
    )
    const events = await observation.data.readEvents()
    this.retained = events
    observation[Symbol.dispose]()
    return { events: events.length }
  }

  private async measureSurfaceRelease(retain: boolean): Promise<{
    readonly events: number
    readonly released: boolean
  }> {
    const data = await this.ctx.sessionData.open(
      brandString<SessionId>(SYNTHETIC_SESSION_ID),
      { mode: 'write' },
    )
    this.data = data
    const session = this.ctx.sessions.prepare(data, { mode: 'restore' })
    this.detachSession = this.ctx.sessions.enter(session)
    this.ctx.sessions.announce(session)
    const surface = [...session.surface.nodes]
    const head = surface[0]
    if (head === undefined) throw new Error('surface-release source has no surface messages')
    const [headEvent] = await session.readEvents(SessionLogOffset(head), SessionLogOffset(head + 1))
    const retired = headEvent?.type === 'system/message' ? surface.slice(1) : surface
    const first = retired[0]
    const last = retired.at(-1)
    if (first === undefined || last === undefined) {
      throw new Error('surface-release source has no replaceable surface messages')
    }
    const replacement = createUserMessage({
      content: [{ type: 'text', text: 'surface release benchmark' }],
      source: { kind: 'user' },
    })
    session.append('user/message', replacement, {
      surfaceOp: { op: 'replace', startSeq: first, endSeq: last },
      sourceEventSeqs: retired,
    })
    if (!await this.ctx.sessions.flush(session)) {
      throw new Error('surface-release source has no persistence listener')
    }
    const released = retain ? false : (await session.releaseRetiredEvents?.(retired)) ?? false
    if (!retain && !released) {
      throw new Error('retired surface bodies were not released')
    }
    this.retained = { session, data, replacement, retiredCount: retired.length }
    return { events: session.seq, released }
  }
}

assertBuiltBenchmarkRuntime(import.meta.url, {
  '@deepseek-ai/dsh-session-persistence-jsonl': import.meta.resolve('@deepseek-ai/dsh-session-persistence-jsonl'),
})

const [root, scenarioValue] = process.argv.slice(2)
const scenarios: readonly SessionOpenBenchmarkScenario[] = [
  'phase-migrate',
  'phase-steady',
  'first-history',
  'first-history-encoded',
  'agent-resume',
  'agent-resume-observed',
  'history-pages',
  'history-complete',
  'surface-release',
  'surface-retain',
]
if (root === undefined || !scenarios.includes(scenarioValue as SessionOpenBenchmarkScenario)) {
  throw new Error('usage: session-open.worker.js <root> <phase-migrate|phase-steady|first-history|first-history-encoded|agent-resume|agent-resume-observed|history-pages|history-complete|surface-release|surface-retain>')
}
const scenario = scenarioValue as SessionOpenBenchmarkScenario
const host = await SessionBenchmarkHost.create(root, scenario)
let report: SessionOpenWorkerReport
try {
  report = await host.measure()
} finally {
  await host.dispose()
}
process.stdout.write(`${JSON.stringify(report)}\n`)
