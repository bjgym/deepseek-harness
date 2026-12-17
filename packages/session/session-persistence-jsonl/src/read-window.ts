/** Bounded reads over current-format Zstandard JSONL event frames. */

import { open, type FileHandle } from 'node:fs/promises'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { isSessionFormatJsonObject, SessionFormatError } from '@deepseek-ai/dsh-session-format'
import { releasedV4SessionFormatCodec } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import {
  SessionHandleClosedError,
  SessionPersistenceCorruptionError,
  SessionReadWindowUnavailableError,
  validateStoredEvents,
  type SessionHandleReadOptions,
  type SessionReadWindow,
} from '@deepseek-ai/dsh-session-persistence'
import { decompressZstdFrame, scanZstdFramesFromFile, type ZstdFrameRange } from './zstd.ts'

interface FrameMetadata {
  readonly firstSeq: number
  readonly count: number
}

/**
 * Create a corruption error carrying the storage location context used by JSONL reads.
 * @param id - Session being read.
 * @param path - raw artifact path.
 * @param detail - corruption detail.
 * @param cause - original decode or validation failure.
 * @returns the classified persistence error.
 */
function corrupt(
  id: SessionId,
  path: string,
  detail: string,
  cause?: unknown,
): SessionPersistenceCorruptionError {
  return new SessionPersistenceCorruptionError(
    `session "${id}": stored log is corrupt: ${detail} (raw log: ${path})`,
    cause === undefined ? {} : { cause },
  )
}

/**
 * Yield complete JSONL event rows from one decompressed frame.
 * @param plaintext - decompressed event-frame bytes.
 * @param id - Session being read.
 * @param path - raw artifact path.
 * @param frame - compressed frame range for diagnostics.
 * @returns indexed rows in file order.
 */
function* frameRows(
  plaintext: Buffer,
  id: SessionId,
  path: string,
  frame: ZstdFrameRange,
): Generator<{ readonly index: number; readonly line: Buffer }> {
  if (plaintext.length === 0 || plaintext.at(-1) !== 0x0A) {
    throw corrupt(id, path, `event frame ${frame.start}-${frame.end} is not newline-terminated`)
  }
  let start = 0
  let index = 0
  while (start < plaintext.length) {
    const newline = plaintext.indexOf(0x0A, start)
    /* v8 ignore next -- the final-newline check above guarantees every iteration finds a newline. */
    if (newline === -1) throw corrupt(id, path, `event frame ${frame.start}-${frame.end} is malformed`)
    yield { index, line: plaintext.subarray(start, newline) }
    start = newline + 1
    index += 1
  }
}

/**
 * Decode one physical event row into the logical event vocabulary.
 * @param line - one JSONL row without its newline.
 * @param id - Session being read.
 * @param path - raw artifact path.
 * @param frame - compressed frame range for diagnostics.
 * @param index - zero-based row position within the frame.
 * @returns the decoded event.
 */
function decodeStoredEventRow(
  line: Buffer,
  id: SessionId,
  path: string,
  frame: ZstdFrameRange,
  index: number,
): SessionEvent {
  let value: unknown
  try {
    value = JSON.parse(line.toString('utf8'))
  } catch (error) {
    throw corrupt(id, path, `event frame ${frame.start}-${frame.end} row ${index} is not valid JSON`, error)
  }
  if (!isSessionFormatJsonObject(value)) {
    throw corrupt(id, path, `event frame ${frame.start}-${frame.end} row ${index} is not a JSON object`)
  }
  const seq = value['seq']
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw corrupt(id, path, `event frame ${frame.start}-${frame.end} row ${index} has an invalid sequence`)
  }
  try {
    return releasedV4SessionFormatCodec.decodeRowAt(value, seq) as SessionEvent
  } catch (error) {
    if (error instanceof SessionFormatError) {
      throw corrupt(id, path, `event frame ${frame.start}-${frame.end} row ${index}: ${error.message}`, error)
    }
    throw corrupt(id, path, `event frame ${frame.start}-${frame.end} row ${index} could not be decoded`, error)
  }
}

/**
 * Read and decompress one pinned Zstandard frame.
 * @param handle - open artifact handle.
 * @param frame - compressed frame range.
 * @param id - Session being read.
 * @param path - raw artifact path.
 * @param size - pinned artifact size.
 * @param signal - optional cancellation.
 * @returns the decompressed frame bytes.
 */
async function readFramePlaintext(
  handle: FileHandle,
  frame: ZstdFrameRange,
  id: SessionId,
  path: string,
  size: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const length = frame.end - frame.start
  if (length <= 0 || frame.start < 0 || frame.end > size) {
    throw new SessionReadWindowUnavailableError(id, 'a pinned event frame lies outside the stored artifact')
  }
  const compressed = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(compressed, filled, length - filled, frame.start + filled)
    signal?.throwIfAborted()
    if (bytesRead === 0) {
      throw new SessionReadWindowUnavailableError(id, 'the stored artifact shrank below a pinned event frame')
    }
    filled += bytesRead
  }
  try {
    return await decompressZstdFrame(compressed)
  } catch (error: unknown) {
    if (signal?.aborted === true) signal.throwIfAborted()
    throw corrupt(id, path, `Zstandard event frame ${frame.start}-${frame.end} failed decompression`, error)
  }
}

/**
 * Validate one complete event frame and derive its sequence coverage.
 * @param handle - open artifact handle.
 * @param frame - compressed frame range.
 * @param header - pinned Session header.
 * @param path - raw artifact path.
 * @param size - pinned artifact size.
 * @param signal - optional cancellation.
 * @returns the first sequence and event count of the frame.
 */
async function decodeFrameMetadata(
  handle: FileHandle,
  frame: ZstdFrameRange,
  header: SessionHeader,
  path: string,
  size: number,
  signal: AbortSignal | undefined,
): Promise<FrameMetadata> {
  const id = header.id
  const plaintext = await readFramePlaintext(handle, frame, id, path, size, signal)
  let firstSeq: number | undefined
  let expectedSeq: number | undefined
  let count = 0
  for (const row of frameRows(plaintext, id, path, frame)) {
    signal?.throwIfAborted()
    const event = decodeStoredEventRow(row.line, id, path, frame, row.index)
    if (expectedSeq !== undefined && event.seq !== expectedSeq) {
      throw corrupt(
        id,
        path,
        `event frame ${frame.start}-${frame.end} has sequence ${String(event.seq)} where ${String(expectedSeq)} was expected`,
      )
    }
    expectedSeq = event.seq + 1
    validateStoredEvents(header, [event], { kind: 'jsonl', path })
    firstSeq ??= event.seq
    count += 1
  }
  if (firstSeq === undefined) {
    throw corrupt(id, path, `event frame ${frame.start}-${frame.end} contains no events`)
  }
  return { firstSeq, count }
}

/**
 * Open a bounded read window over one current-format, unseeded Zstandard JSONL log.
 * @param header - pinned stored header.
 * @param path - selected current-generation artifact path.
 * @param signal - optional cancellation.
 * @param options - optional durable-prefix pin supplied by an active writer.
 * @returns the window, or `undefined` for unsupported shapes such as a torn tail.
 */
export async function openZstdReadWindow(
  header: SessionHeader,
  path: string,
  signal?: AbortSignal,
  options: {
    /** Durable artifact size captured at the writer's serialized snapshot. */
    readonly pinnedSize?: number
    /** Event count the writer acknowledged for that durable prefix. */
    readonly expectedEventCount?: SessionLogOffset
  } = {},
): Promise<SessionReadWindow | undefined> {
  if (header.isSeeded) return undefined
  signal?.throwIfAborted()
  const handle = await open(path, 'r')
  try {
    signal?.throwIfAborted()
    const identity = await handle.stat({ bigint: true })
    signal?.throwIfAborted()
    const size = options.pinnedSize ?? Number(identity.size)
    if (!Number.isSafeInteger(size) || size < 0 || size > Number(identity.size)) return undefined
    const scan = await scanZstdFramesFromFile(handle, size, signal)
    if (scan.tornStart !== undefined || scan.frames.length === 0) return undefined
    const eventFrames = scan.frames.slice(1)
    if (eventFrames.length === 0) {
      if (options.expectedEventCount !== undefined && options.expectedEventCount !== 0) return undefined
      return new ZstdJsonlReadWindow(header, path, eventFrames, size, SessionLogOffset(0), [], 0)
    }
    const frameMeta = new Array<FrameMetadata | undefined>(eventFrames.length)
    const lastIndex = eventFrames.length - 1
    const lastFrame = eventFrames[lastIndex] as ZstdFrameRange
    const lastMeta = await decodeFrameMetadata(handle, lastFrame, header, path, size, signal)
    frameMeta[lastIndex] = lastMeta
    const eventCount = lastMeta.firstSeq + lastMeta.count
    if (options.expectedEventCount !== undefined && options.expectedEventCount !== eventCount) return undefined
    return new ZstdJsonlReadWindow(header, path, eventFrames, size, SessionLogOffset(eventCount), frameMeta, lastIndex)
  } finally {
    await handle.close()
  }
}

/** One pinned event-log window whose frame index grows backward as reads need it. */
class ZstdJsonlReadWindow implements SessionReadWindow {
  readonly inheritedEventCount = SessionLogOffset(0)
  private closed = false

  /**
   * @param header - pinned stored header.
   * @param path - selected current-generation artifact path.
   * @param eventFrames - complete compressed event frames after the header frame.
   * @param size - pinned artifact size.
   * @param eventCount - stored event count derived from the final event.
   * @param frameMeta - sequence metadata for frames already decoded.
   * @param scanFrom - oldest event-frame index whose metadata is known.
   */
  constructor(
    readonly header: SessionHeader,
    private readonly path: string,
    private readonly eventFrames: readonly ZstdFrameRange[],
    private readonly size: number,
    readonly eventCount: SessionLogOffset,
    private readonly frameMeta: Array<FrameMetadata | undefined>,
    private scanFrom: number,
  ) {}

  get id(): SessionId {
    return this.header.id
  }

  async read(
    offset = 0,
    length = Number.MAX_SAFE_INTEGER,
    options?: SessionHandleReadOptions,
  ): Promise<{ readonly eventState: 'detached'; readonly events: readonly SessionEvent[] }> {
    if (this.closed) throw new SessionHandleClosedError(this.id, 'read')
    options?.signal?.throwIfAborted()
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      throw /* plain-error: the bounded window mirrors SessionHandle.read argument validation. */ new RangeError('read offset and length must be non-negative safe integers')
    }
    const available = Math.max(0, this.eventCount - offset)
    const count = Math.min(length, available)
    if (count === 0) return { eventState: 'detached', events: [] }
    const end = offset + count
    const handle = await open(this.path, 'r')
    try {
      await this.ensureCoverage(handle, offset, options?.signal)
      options?.signal?.throwIfAborted()
      const events: SessionEvent[] = []
      for (let index = this.scanFrom; index < this.eventFrames.length; index += 1) {
        const meta = this.frameMeta[index]
        const frame = this.eventFrames[index]
        if (meta === undefined || frame === undefined) {
          throw corrupt(this.id, this.path, `event frame ${String(index)} is missing its sequence index`)
        }
        const frameEnd = meta.firstSeq + meta.count
        if (frameEnd <= offset) continue
        if (meta.firstSeq >= end) break
        const localStart = Math.max(0, offset - meta.firstSeq)
        const localEnd = Math.min(meta.count, end - meta.firstSeq)
        const plaintext = await readFramePlaintext(handle, frame, this.id, this.path, this.size, options?.signal)
        for (const row of frameRows(plaintext, this.id, this.path, frame)) {
          if (row.index < localStart) continue
          if (row.index >= localEnd) break
          options?.signal?.throwIfAborted()
          const event = decodeStoredEventRow(row.line, this.id, this.path, frame, row.index)
          if (event.seq !== meta.firstSeq + row.index) {
            throw corrupt(
              this.id,
              this.path,
              `event frame ${frame.start}-${frame.end} has sequence ${String(event.seq)} where ${String(meta.firstSeq + row.index)} was expected`,
            )
          }
          events.push(event)
        }
      }
      if (events.length !== count) {
        throw corrupt(
          this.id,
          this.path,
          `bounded read requested ${String(count)} events but decoded ${String(events.length)}`,
        )
      }
      const validated = validateStoredEvents(this.header, events, { kind: 'jsonl', path: this.path })
      return { eventState: 'detached', events: validated }
    } finally {
      await handle.close()
    }
  }

  /**
   * Decode older frames backward until the requested sequence has frame metadata.
   * @param handle - open artifact handle.
   * @param offset - requested first sequence.
   * @param signal - optional cancellation.
   */
  private async ensureCoverage(
    handle: FileHandle,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    while (this.scanFrom > 0) {
      const current = this.frameMeta[this.scanFrom]
      if (current === undefined) {
        throw corrupt(this.id, this.path, `event frame ${String(this.scanFrom)} is missing its sequence index`)
      }
      if (current.firstSeq <= offset) break
      const nextIndex = this.scanFrom - 1
      const frame = this.eventFrames[nextIndex]
      if (frame === undefined) {
        throw corrupt(this.id, this.path, `event frame ${String(nextIndex)} is not present`)
      }
      const next = await decodeFrameMetadata(handle, frame, this.header, this.path, this.size, signal)
      if (next.firstSeq + next.count !== current.firstSeq) {
        throw corrupt(
          this.id,
          this.path,
          `event frame ${String(nextIndex)} ends at sequence ${String(next.firstSeq + next.count - 1)} before frame ${String(this.scanFrom)} starts at ${String(current.firstSeq)}`,
        )
      }
      this.frameMeta[nextIndex] = next
      this.scanFrom = nextIndex
    }
    if (this.eventFrames.length > 0) {
      const first = this.frameMeta[this.scanFrom]
      if (first === undefined) {
        throw corrupt(this.id, this.path, `event frame ${String(this.scanFrom)} is missing its sequence index`)
      }
      if (this.scanFrom === 0 && first.firstSeq !== 0) {
        throw corrupt(this.id, this.path, `the stored event sequence starts at ${String(first.firstSeq)} instead of 0`)
      }
    }
  }

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}
