import { afterEach, describe, expect, it } from 'vitest'
import { LlmError, createUserMessage } from '@deepseek-ai/dsh-llm'
import { adapter, chunks, MODEL, options, server } from './helpers.ts'

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!()
})

describe('DeepSeek request byte budget', () => {
  it('rejects an oversized serialized body before dispatch', async () => {
    const http = await server()
    cleanup.push(() => http.close())
    const llm = adapter({ baseURL: http.url, maxRequestBytes: 100 })

    await expect(chunks(llm.stream(options()))).rejects.toMatchObject({
      code: 'REQUEST_TOO_LARGE',
      failure: { maxRequestBytes: 100, requestBytes: expect.any(Number) as number },
    })
    expect(http.requests).toHaveLength(0)
    expect(await llm.resolveModel('deepseek-official', MODEL)).toMatchObject({ maxRequestBytes: 100 })
  })

  it('measures UTF-8 bytes and accepts exactly the route limit', async () => {
    const http = await server()
    cleanup.push(() => http.close())
    const text = '你'.repeat(400)
    const request = options({ messages: [createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    })] })
    const probe = adapter({ baseURL: http.url, maxRequestBytes: 1 })
    let failure: unknown
    try {
      await chunks(probe.stream(request))
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(LlmError)
    if (!(failure instanceof LlmError)) throw new Error('expected LlmError')
    const requestBytes = failure.failure.requestBytes
    if (requestBytes === undefined) throw new Error('expected measured requestBytes')
    expect(requestBytes).toBeGreaterThan(text.length)
    expect(http.requests).toHaveLength(0)

    const exact = adapter({ baseURL: http.url, maxRequestBytes: requestBytes })
    await expect(chunks(exact.stream(request))).resolves.not.toHaveLength(0)
    expect(http.requests).toHaveLength(1)

    const below = adapter({ baseURL: http.url, maxRequestBytes: requestBytes - 1 })
    await expect(chunks(below.stream(request))).rejects.toMatchObject({
      code: 'REQUEST_TOO_LARGE',
      failure: { requestBytes, maxRequestBytes: requestBytes - 1 },
    })
    expect(http.requests).toHaveLength(1)
  })
})
