import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { memoryAuth } from './auth-double.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

beforeEach(() => {
  vi.stubEnv('PI_TEST_KEY', 'test-key')
})

describe('pi-ai request byte budget', () => {
  it('rejects an oversized provider payload before dispatch', async () => {
    const server = await mockServer([{ events: [] }])
    const llm = new PiAiAdapter({
      profiles: () => resolveProfiles({
        deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL: server.url, maxRequestBytes: 100 },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
    })

    await expect((async () => {
      for await (const _chunk of llm.stream({
        provider: 'deepseek',
        model: 'deepseek-flash',
        messages: [createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'hello' }],
        })],
      })) {
        // The adapter must fail before yielding any provider output.
      }
    })()).rejects.toMatchObject({
      code: 'REQUEST_TOO_LARGE',
      failure: { maxRequestBytes: 100, requestBytes: expect.any(Number) as number },
    })
    expect(server.requests).toHaveLength(0)
    expect(await llm.resolveModel('deepseek', 'deepseek-flash')).toMatchObject({ maxRequestBytes: 100 })
  })

  it('measures UTF-8 bytes and accepts exactly the route limit', async () => {
    const server = await mockServer([{ events: textEvents }])
    const text = '你'.repeat(400)
    const request = {
      provider: 'deepseek',
      model: 'deepseek-flash',
      messages: [createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      })],
    }
    const make = (maxRequestBytes: number) => new PiAiAdapter({
      profiles: () => resolveProfiles({
        deepseek: { apiKeyEnv: 'PI_TEST_KEY', baseURL: server.url, maxRequestBytes },
      }),
      resolveApiKey: () => Promise.resolve('test-key'),
      auth: memoryAuth(),
    })
    const drain = async (llm: PiAiAdapter): Promise<void> => {
      for await (const _chunk of llm.stream(request)) {
        // Consume the accepted request through its terminal finish.
      }
    }
    let failure: unknown
    try {
      await drain(make(1))
    } catch (error: unknown) {
      failure = error
    }
    expect(failure).toBeInstanceOf(LlmError)
    if (!(failure instanceof LlmError)) throw new Error('expected LlmError')
    const requestBytes = failure.failure.requestBytes
    if (requestBytes === undefined) throw new Error('expected measured requestBytes')
    expect(requestBytes).toBeGreaterThan(text.length)
    expect(server.requests).toHaveLength(0)

    await expect(drain(make(requestBytes))).resolves.toBeUndefined()
    expect(server.requests).toHaveLength(1)
    await expect(drain(make(requestBytes - 1))).rejects.toMatchObject({
      code: 'REQUEST_TOO_LARGE',
      failure: { requestBytes, maxRequestBytes: requestBytes - 1 },
    })
    expect(server.requests).toHaveLength(1)
  })
})
