/**
 * The surface fold: replays `surfaceOp` markers and message projections over a
 * session event log, as one complete pass ({@link foldSurface}) or
 * incrementally behind `session.surface` ({@link SurfaceManager}).
 *
 * @module @deepseek-ai/dsh-session-store/surface
 */

import type { Message, ToolSchema } from '@deepseek-ai/dsh-llm'
import { HarnessError } from '@deepseek-ai/dsh-error'
import { SESSION_EVENT_UNAVAILABLE } from '@deepseek-ai/dsh-session-data'
import {
  assertSourceEventReferences,
  deriveEventMessage,
  isSurfaceEvent,
  MESSAGE_PROJECTION_EVENT_TYPES,
  SessionLogOffset,
  SessionSeq,
  validateSessionEventData,
  validateSurfaceMetadata,
} from '@deepseek-ai/dsh-session'
import type {
  SessionEvent,
  SessionMessageProjection,
  SessionSeqCursor,
  SessionSurface,
  SurfaceFoldReplacement,
  SurfaceFoldResult,
  SurfaceOp,
  SurfaceEvent,
  SystemSurfaceNode,
} from '@deepseek-ai/dsh-session'

function eventUnavailable(seq: SessionSeq): never {
  throw new HarnessError(`session surface requires event seq ${seq}, which is no longer resident`, SESSION_EVENT_UNAVAILABLE)
}

/** Whether a payload field is a JSON object rather than an array or scalar. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Mutable state shared by complete and incremental folds. */
interface SurfaceFoldState {
  nodes: SessionSeq[]
  replaceGeneration: number
  contentGeneration: number
  projectedMessages: Map<SessionSeq, Message>
  projections: Set<SessionMessageProjection>
}

/** A validated replacement transition that has not mutated fold state yet. */
interface SurfaceReplacePlan extends SurfaceFoldReplacement {
  kind: 'replace'
  startIdx: number
  endIdx: number
}

/** One validated surface transition that has not mutated fold state yet. */
type SurfacePlan =
  | { kind: 'append'; seq: SessionSeq }
  | SurfaceReplacePlan
  | { kind: 'project'; projection: SessionMessageProjection; messages: ReadonlyMap<SessionSeq, Message> }

/** Create an empty surface fold state. */
function createFoldState(): SurfaceFoldState {
  return { nodes: [], replaceGeneration: 0, contentGeneration: 0, projectedMessages: new Map(), projections: new Set() }
}

/**
 * Retain the fields built-in surface checks read while dropping message
 * payloads that only message projections inspect.
 * @param event - accepted surface event.
 * @returns a content-free event safe for metadata-only retention.
 */
function compactSurfaceEvent(event: SessionEvent): SessionEvent {
  switch (event.type) {
    case 'user/message':
      return { ...event, data: { ...event.data, content: [] } }
    case 'assistant/message':
      return { ...event, data: { ...event.data, stream: [], message: { ...event.data.message, content: [] } } }
    case 'system/message':
      return { ...event, data: { ...event.data, message: { ...event.data.message, content: [] } } }
    case 'developer/message':
      return { ...event, data: { ...event.data, message: { ...event.data.message, content: [] } } }
    case 'tool/result':
      return { ...event, data: { ...event.data, message: { ...event.data.message, content: [] } } }
    default:
      return event
  }
}

/** Resolve tool additions against their immutable historical request header. */
function assertDeveloperHeader(
  event: SessionEvent,
  read: (seq: number) => SessionEvent | undefined,
): void {
  if (event.type !== 'developer/message') return
  validateSessionEventData(event, `developer/message at seq ${event.seq}`)
  if (event.data.headerSeq === undefined) return
  const headerSeq = event.data.headerSeq
  const headerEvent = read(headerSeq)
  if (headerSeq >= event.seq || headerEvent?.type !== 'request/header') {
    throw new Error('developer/message headerSeq must reference an earlier request/header')
  }
  for (const block of event.data.message.content) {
    if (block.type !== 'tool-addition') continue
    const definitions = headerEvent.data.header.tools?.filter(tool => tool.name === block.toolName) ?? []
    if (definitions.length !== 1) {
      throw new Error(`developer/message tool-addition "${block.toolName}" must name exactly one tool in headerSeq ${headerSeq}`)
    }
    const definition = definitions[0] as ToolSchema
    if (typeof definition.description !== 'string' || !isRecord(definition.parameters)) {
      throw new Error(`developer/message tool-addition "${block.toolName}" requires a complete tool definition in headerSeq ${headerSeq}`)
    }
    if (Object.hasOwn(definition, 'deferLoading') && definition.deferLoading !== true) {
      throw new Error('developer/message referenced tool deferLoading must be true when present')
    }
  }
}

/** Locate one replacement range without mutating the current fold state. */
function replacementRange(
  state: SurfaceFoldState,
  op: Extract<SurfaceOp, { op: 'replace' }>,
): Pick<SurfaceReplacePlan, 'startIdx' | 'endIdx' | 'shadowedSeqs'> {
  const startIdx = state.nodes.indexOf(op.startSeq)
  if (startIdx === -1) {
    throw new Error(`surface replace: start seq ${op.startSeq} not found in surface`)
  }
  const endIdx = state.nodes.indexOf(op.endSeq)
  if (endIdx === -1) {
    throw new Error(`surface replace: end seq ${op.endSeq} not found in surface`)
  }
  if (startIdx > endIdx) {
    throw new Error(`surface replace: start seq ${op.startSeq} (index ${startIdx}) is after end seq ${op.endSeq} (index ${endIdx})`)
  }
  return {
    startIdx,
    endIdx,
    shadowedSeqs: state.nodes.slice(startIdx, endIdx + 1),
  }
}

/**
 * Deep structural equality over the session-event JSON value domain
 * (null/boolean/number/string, arrays, plain objects). Replaces
 * `node:util`'s isDeepStrictEqual to keep this module browser-safe.
 */
function isDeepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, i) => isDeepEqualJson(item, b[i]))
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const aKeys = Object.keys(a)
  const bRecord = b as Record<string, unknown>
  if (aKeys.length !== Object.keys(b).length) return false
  return aKeys.every(key => Object.hasOwn(b, key) && isDeepEqualJson((a as Record<string, unknown>)[key], bRecord[key]))
}

/** Restrict a tool-result replacement to one current result's content. */
function assertToolResultRewrite(
  event: SessionEvent,
  shadowedSeqs: readonly SessionSeq[],
  read: (seq: number) => SessionEvent | undefined,
): void {
  if (event.type !== 'tool/result') return
  if (shadowedSeqs.length !== 1) {
    throw new Error('tool/result surface replacement must rewrite exactly one current node')
  }
  for (const originalSeq of shadowedSeqs) {
    const original = read(originalSeq)
    if (original?.type !== 'tool/result') {
      throw new Error('tool/result surface replacement must target a current tool/result')
    }
    const originalRest = { ...original.data } as Record<string, unknown>
    const replacementRest = { ...event.data } as Record<string, unknown>
    originalRest['message'] = {
      ...original.data.message,
      content: null,
    }
    replacementRest['message'] = {
      ...event.data.message,
      content: null,
    }
    if (!isDeepEqualJson(originalRest, replacementRest)) {
      throw new Error('tool/result surface replacement may change only content')
    }
  }
}

/**
 * Protect the system prompt at surface node 0. A replacement covering node 0
 * while that node is a `system/message` must itself be a `system/message` over
 * exactly that node; later system nodes carry no protection and a compaction
 * range may shadow them.
 */
function assertSystemHeadRewrite(
  event: SessionEvent,
  state: SurfaceFoldState,
  startIdx: number,
  shadowedSeqs: readonly SessionSeq[],
  read: (seq: number) => SessionEvent | undefined,
): void {
  if (startIdx !== 0) return
  const head = read(state.nodes[0] as number)
  if (head?.type !== 'system/message') return
  if (event.type !== 'system/message' || shadowedSeqs.length !== 1) {
    throw new Error('surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node')
  }
}

/** Validate one event at its replay boundary and prepare its atomic fold transition. */
function planSurfaceEvent(
  state: SurfaceFoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
  read: (seq: number) => SessionEvent | undefined,
  projections: readonly SessionMessageProjection[],
): SurfacePlan | undefined {
  if (event.seq !== expectedSeq) {
    throw new Error(`session event seq ${event.seq} is not contiguous; expected ${expectedSeq}`)
  }
  const surfaceOp = validateSurfaceMetadata(event)
  assertDeveloperHeader(event, read)
  const projection = projections.find(item => item.type === event.type)
  if (projection !== undefined) {
    let nodeSet: Set<SessionSeq> | undefined
    return { kind: 'project', projection, messages: projection.project(event, {
      nodes: state.nodes,
      messages: state.projectedMessages,
      eventAt(seq) {
        nodeSet ??= new Set(state.nodes)
        if (!nodeSet.has(seq)) return undefined
        const source = read(seq)
        if (source === undefined) eventUnavailable(seq)
        return source
      },
    }) }
  }
  if (MESSAGE_PROJECTION_EVENT_TYPES.has(event.type)) {
    throw new Error(`session event "${event.type}" requires a message projection; load its owning plugin or supply its projection definition`)
  }
  if (surfaceOp === undefined) return
  if (surfaceOp === 'append') {
    return { kind: 'append', seq: event.seq }
  }
  const range = replacementRange(state, surfaceOp)
  assertSourceEventReferences(event, range.shadowedSeqs)
  assertToolResultRewrite(event, range.shadowedSeqs, read)
  assertSystemHeadRewrite(event, state, range.startIdx, range.shadowedSeqs, read)
  return {
    kind: 'replace',
    seq: event.seq,
    start: surfaceOp.startSeq,
    end: surfaceOp.endSeq,
    ...range,
  }
}

/** Resolve one event from a committed log or a validated pending batch. */
function createEventReader(
  events: readonly (SessionEvent | undefined)[],
  baseSeq: SessionLogOffset,
  candidates?: readonly SessionEvent[],
): (seq: number) => SessionEvent | undefined {
  return (seq) => {
    const index = seq - baseSeq
    return index < events.length ? events[index] : candidates?.[index - events.length]
  }
}

/** Apply one event and return replacement metadata only when one occurred. */
function applySurfaceEvent(
  state: SurfaceFoldState,
  event: SessionEvent,
  expectedSeq: SessionSeq,
  read: (seq: number) => SessionEvent | undefined,
  projections: readonly SessionMessageProjection[],
): SurfaceFoldReplacement | undefined {
  const plan = planSurfaceEvent(state, event, expectedSeq, read, projections)
  return applySurfacePlan(state, plan)
}

/** Commit one previously validated surface transition. */
function applySurfacePlan(
  state: SurfaceFoldState,
  plan: SurfacePlan | undefined,
): SurfaceFoldReplacement | undefined {
  if (plan?.kind === 'append') {
    state.nodes.push(plan.seq)
  } else if (plan?.kind === 'replace') {
    for (const seq of plan.shadowedSeqs) state.projectedMessages.delete(seq)
    state.nodes.splice(plan.startIdx, plan.endIdx - plan.startIdx + 1, plan.seq)
    state.replaceGeneration += 1
    state.contentGeneration += 1
  } else if (plan?.kind === 'project') {
    for (const [seq, message] of plan.messages) state.projectedMessages.set(seq, message)
    state.projections.add(plan.projection)
    state.contentGeneration += 1
  }
  if (plan?.kind !== 'replace') return
  return {
    seq: plan.seq,
    start: plan.start,
    end: plan.end,
    shadowedSeqs: plan.shadowedSeqs,
  }
}

/**
 * Replay a complete session log through the canonical surface fold.
 * @param events - session events in contiguous seq order.
 * @param projections - pure interpreters for plugin-owned message changes; required definitions must be supplied.
 * @returns detached current sequences and replacement history.
 * @throws when an interpreter is missing or an event violates its projection, surface metadata, source attribution, or replacement rules.
 */
export function foldSurface(events: readonly SessionEvent[], projections: readonly SessionMessageProjection[] = []): SurfaceFoldResult {
  const state = createFoldState()
  const replacements: SurfaceFoldReplacement[] = []
  const read = createEventReader(events, SessionLogOffset(0))
  for (const [index, event] of events.entries()) {
    const replacement = applySurfaceEvent(
      state,
      event,
      SessionSeq(index),
      read,
      projections,
    )
    if (replacement !== undefined) replacements.push(replacement)
  }
  return { nodes: [...state.nodes], replacements, projectedMessages: new Map(state.projectedMessages) }
}

/**
 * Retention options for compact stored-surface validation.
 */
export interface StoredSurfaceValidatorOptions {
  /**
   * Retain only content-free message shells and the metadata built-in surface
   * checks read. A compact validator rejects a message-projection event before
   * interpreting it; callers restart with full bodies so projections observe
   * the stored payload unchanged.
   */
  readonly compactSurfaceBodies?: boolean
}

/**
 * Incremental surface validator for a complete log read in bounded chunks.
 * It retains request headers and the current surface metadata; full mode keeps
 * event bodies, while compact mode keeps content-free shells that satisfy
 * built-in transition checks and rejects projection events for a full restart.
 */
export class StreamingSurfaceValidator {
  private readonly state = createFoldState()
  private readonly surfaceEvents = new Map<SessionSeq, SessionEvent>()
  private readonly headers = new Map<SessionSeq, SessionEvent>()
  private nextSeq = 0
  private readonly compact: boolean

  /**
   * @param projections - message definitions required by the stored log.
   * @param options - retention mode; compact validators reject projection events before interpreting them.
   */
  constructor(
    private readonly projections: readonly SessionMessageProjection[] = [],
    options?: StoredSurfaceValidatorOptions,
  ) {
    this.compact = options?.compactSurfaceBodies === true
  }

  /**
   * Validate one event at the next sequence and advance the retained surface.
   * @param event - next committed event in the stored log.
   * @throws when the sequence, surface metadata, missing message projection, or replacement rules fail.
   */
  validate(event: SessionEvent): void {
    if (this.compact && this.projections.some(item => item.type === event.type)) {
      throw new Error(`compact stored surface validation requires full bodies for message projection event "${event.type}"`)
    }
    const expectedSeq = SessionSeq(this.nextSeq)
    const read = (seq: number): SessionEvent | undefined => {
      const key = SessionSeq(seq)
      return this.surfaceEvents.get(key) ?? this.headers.get(key)
    }
    const plan = planSurfaceEvent(this.state, event, expectedSeq, read, this.projections)
    applySurfacePlan(this.state, plan)
    if (event.type === 'request/header') this.headers.set(event.seq, event)
    const retained = this.compact ? compactSurfaceEvent(event) : event
    if (plan?.kind === 'append') {
      this.surfaceEvents.set(event.seq, retained)
    } else if (plan?.kind === 'replace') {
      for (const seq of plan.shadowedSeqs) this.surfaceEvents.delete(seq)
      this.surfaceEvents.set(event.seq, retained)
    }
    this.nextSeq += 1
  }

  /**
   * Return retained current surface events in folded order.
   * Compact validators return content-free shells; use the default mode for message bodies.
   * @returns the retained current surface events.
   */
  currentSurface(): readonly SurfaceEvent[] {
    return this.state.nodes.map((seq) => {
      const event = this.surfaceEvents.get(seq)
      if (event === undefined || !isSurfaceEvent(event)) {
        /* v8 ignore next -- validate retains every current surface node as its surface event. */
        throw new Error(`stored surface event seq ${seq} is not retained as a surface event`)
      }
      return event
    })
  }
}

/** Incremental ordered surface view and append-boundary validator. */
export class SurfaceManager implements SessionSurface {
  /** Shared transition state; replacement history is not retained. */
  private _state = createFoldState()
  /** Last processed absolute seq. */
  private _lastProcessedSeq: SessionSeqCursor
  /** Candidate already validated by `validateNext`, pending exact log admission. */
  private _pendingPlan: { event: SessionEvent; expectedSeq: SessionSeq; plan: SurfacePlan | undefined } | undefined

  /**
   * @param log - Contiguous complete log or loaded event window.
   * @param baseSeq - Absolute sequence of the window's first event.
   * @param projections - live borrowed definitions; removing a used definition invalidates further reads.
   */
  constructor(
    private log: readonly (SessionEvent | undefined)[],
    private readonly baseSeq: SessionLogOffset = SessionLogOffset(0),
    private readonly projections: readonly SessionMessageProjection[] = [],
  ) {
    this._lastProcessedSeq = baseSeq === 0 ? -1 : SessionSeq(baseSeq - 1)
  }

  /**
   * Validate every event already in the log through the surface. Session
   * construction uses this when the data shares its live event array instead
   * of replaying into a separate log.
   * @throws when an event violates its transition, using the seed replay index.
   */
  assertComplete(): void {
    try {
      this._assertProjections()
      if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    } catch (error: unknown) {
      if (error instanceof HarnessError && error.code === SESSION_EVENT_UNAVAILABLE) throw error
      const index = this._lastProcessedSeq + 1 - this.baseSeq
      throw /* plain-error: seed surface validation reports the invalid event index. */ new Error(`invalid seed event at index ${index}: ${error instanceof Error ? error.message : 'invalid surface metadata'}`)
    }
  }

  /**
   * Validate the next candidate without mutating the committed surface.
   * @param event - candidate event that has not entered the log yet.
   */
  validateNext(event: SessionEvent): void {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    const expectedSeq = SessionSeq(this.baseSeq + this.log.length)
    this._pendingPlan = {
      event,
      expectedSeq,
      plan: planSurfaceEvent(
        this._state,
        event,
        expectedSeq,
        createEventReader(this.log, this.baseSeq),
        this.projections,
      ),
    }
  }

  /**
   * Validate consecutive candidates against an isolated surface fold.
   * @param events - candidates immediately following the committed log.
   * @returns a callback adopting the validated fold after all candidates enter the log.
   */
  prepareBatch(events: readonly SessionEvent[]): () => void {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    const lastProcessedSeq = SessionSeq(this.baseSeq + this.log.length + events.length - 1)
    const read = createEventReader(this.log, this.baseSeq, events)
    if (events.every(event => (event.surfaceOp === undefined || event.surfaceOp === 'append')
      && !this.projections.some(projection => projection.type === event.type))) {
      const plans = events.map((event, index) => planSurfaceEvent(
        this._state, event, SessionSeq(this.baseSeq + this.log.length + index), read, this.projections,
      ))
      return () => {
        for (const plan of plans) applySurfacePlan(this._state, plan)
        this._lastProcessedSeq = lastProcessedSeq
        this._pendingPlan = undefined
      }
    }
    const state: SurfaceFoldState = {
      ...this._state,
      nodes: [...this._state.nodes],
      projectedMessages: new Map(this._state.projectedMessages),
      projections: new Set(this._state.projections),
    }
    const plans = events.map((event, index) => {
      const plan = planSurfaceEvent(
        state, event, SessionSeq(this.baseSeq + this.log.length + index), read, this.projections,
      )
      applySurfacePlan(state, plan)
      return plan
    })
    return () => {
      for (const plan of plans) applySurfacePlan(this._state, plan)
      this._lastProcessedSeq = lastProcessedSeq
      this._pendingPlan = undefined
    }
  }

  /** Monotonic count of folded positional replacements. */
  get replaceGeneration(): number {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.replaceGeneration
  }

  /** Monotonic count of committed changes to existing model-visible content. */
  get contentGeneration(): number {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.contentGeneration
  }

  /**
   * Project one message with every committed message projection applied.
   * @param event - message-producing or log-only event.
   * @returns its immutable projected message, or null when it produces none.
   */
  deriveEventMessage(event: SessionEvent): Message | null {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return deriveEventMessage(event, this._state.projectedMessages)
  }

  /** Surface event sequences in model-visible order. */
  get nodes(): readonly SessionSeq[] {
    this._assertProjections()
    if (this._lastProcessedSeq < this.baseSeq + this.log.length - 1) this._processDelta()
    return this._state.nodes
  }

  /** System nodes in surface order, including nodes whose content array is empty; scans current nodes on each read. */
  get systemNodes(): readonly SystemSurfaceNode[] {
    const systems: SystemSurfaceNode[] = []
    for (const seq of this.nodes) {
      const event = this.log[seq - this.baseSeq]
      if (event === undefined) eventUnavailable(seq)
      if (event.type === 'system/message') systems.push({ seq, isEmpty: event.data.message.content.length === 0 })
    }
    return systems
  }

  /** Fold events appended since the previous access. */
  private _processDelta(): void {
    const tailSeq = this.baseSeq + this.log.length - 1
    const read = createEventReader(this.log, this.baseSeq)
    for (let seq = this._lastProcessedSeq + 1; seq <= tailSeq; seq++) {
      const index = seq - this.baseSeq
      const event = this.log[index]
      if (event === undefined) eventUnavailable(SessionSeq(seq))
      const pending = this._pendingPlan
      if (pending?.event === event && pending.expectedSeq === seq) {
        applySurfacePlan(this._state, pending.plan)
      } else {
        applySurfaceEvent(this._state, event, SessionSeq(seq), read, this.projections)
      }
      if (pending !== undefined && pending.expectedSeq <= seq) this._pendingPlan = undefined
      this._lastProcessedSeq = SessionSeq(seq)
    }
  }

  /** Cached messages cannot outlive the definitions that interpreted their log. */
  private _assertProjections(): void {
    const candidate = this._pendingPlan
    const pending = candidate !== undefined && this.log[candidate.expectedSeq - this.baseSeq] === candidate.event
      ? candidate.plan : undefined
    const required = pending?.kind === 'project'
      ? [...this._state.projections, pending.projection]
      : this._state.projections
    for (const projection of required) {
      if (!this.projections.includes(projection)) {
        throw new Error(`session message projection "${projection.type}" was removed or replaced; restore the session with its owning plugin`)
      }
    }
  }
}
