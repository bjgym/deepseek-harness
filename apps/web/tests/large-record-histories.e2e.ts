// Browser coverage for turns carrying large human, Assistant, and Tool-result
// payloads: Summary previews stay bounded, while Chat keeps every payload
// inspectable and allows moving on to later turns.
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  type ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { openSyntheticSession, type SyntheticHistorySession } from './synthetic-session.ts'
import {
  launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { expandOwningTurnProcess, newEnglishPage, saveFailureShot } from './support.ts'

const USER_START = 'LARGE_USER_START'
const USER_END = 'LARGE_USER_END'
const TOOL_START = 'LARGE_TOOL_START'
const TOOL_END = 'LARGE_TOOL_END'
const ASSISTANT_START = 'LARGE_ASSISTANT_START'
const ASSISTANT_END = 'LARGE_ASSISTANT_END'
const SEED_ID = 'large-record-histories-web-e2e'
const CALL_ID = brandString<ToolCallId>('large-record-call-1')

function text(value: string): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: value }]
}

function appendRequestHeader(session: SyntheticHistorySession, turn: number, step: number): void {
  session.append('request/header', {
    header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
    reason: turn === 1 && step === 1 ? 'initial' : 'change',
  })
}

function appendAssistant(
  session: SyntheticHistorySession,
  turn: number,
  step: number,
  body: string,
): void {
  session.append('assistant/message', {
    stream: [],
    turn,
    step,
    message: createAssistantMessage({
      content: text(body),
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
    usage: { inputTokens: 2_000 + turn * 7, outputTokens: 180 + step * 20 },
  }, { surfaceOp: 'append' })
}

async function createLargeRecordFixture(): Promise<{ readonly log: string; readonly title: string }> {
  await using fixture = await openSyntheticSession('large-record-template')
  const { session } = fixture
  const title = 'LARGE_RECORD session'

  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append('system/message', {
    turn: 1,
    step: 1,
    message: createSystemMessage('Synthetic large-record system prompt.'),
  }, { surfaceOp: 'append' })
  const firstUser = session.append('user/message', createUserMessage({
    content: text('LARGE_RECORD_OPEN Review the stored conversation.'),
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  session.append('session/title', {
    title,
    messageSeqs: [firstUser.seq],
    source: { kind: 'fallback' },
  })
  appendRequestHeader(session, 1, 1)
  appendAssistant(session, 1, 1, 'LARGE_RECORD_OPEN_REPLY Ready for the large payloads.')
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 2 })
  session.append('step/start', { turn: 2, step: 1 })
  session.append('user/message', createUserMessage({
    content: text(`${USER_START} ${'u'.repeat(400_000)} ${USER_END}`),
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  appendRequestHeader(session, 2, 1)
  const callArguments = JSON.stringify({ command: 'cat large-output.log', description: 'Read the large output' })
  session.append('assistant/message', {
    stream: [],
    turn: 2,
    step: 1,
    message: createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'The requested output is large; reading it once.' },
        { type: 'tool-call', id: CALL_ID, name: 'bash', arguments: callArguments },
      ],
      source: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    }),
    usage: { inputTokens: 2_500, outputTokens: 240, reasoningTokens: 30 },
  }, { surfaceOp: 'append' })
  const toolCall = session.append('tool/call', {
    turn: 2,
    step: 1,
    callId: CALL_ID,
    name: 'bash',
    arguments: callArguments,
  })
  session.append('tool/result', {
    turn: 2,
    step: 1,
    message: createToolResultMessage({
      callId: CALL_ID,
      content: text(`${TOOL_START}\n${'t'.repeat(800_000)}\n${TOOL_END}`),
      isError: false,
    }),
  }, { surfaceOp: 'append', sourceEventSeqs: [toolCall.seq] })
  session.append('step/end', { turn: 2, step: 1 })
  session.append('step/start', { turn: 2, step: 2 })
  appendRequestHeader(session, 2, 2)
  appendAssistant(session, 2, 2, `${ASSISTANT_START} ${'a'.repeat(400_000)} ${ASSISTANT_END}`)
  session.append('step/end', { turn: 2, step: 2 })
  session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })

  session.append('turn/start', { turn: 3 })
  session.append('step/start', { turn: 3, step: 1 })
  session.append('user/message', createUserMessage({
    content: text('LARGE_RECORD_FOLLOWUP Continue after the large turn.'),
    source: { kind: 'user' },
  }), { surfaceOp: 'append' })
  appendRequestHeader(session, 3, 1)
  appendAssistant(session, 3, 1, 'LARGE_RECORD_FOLLOWUP_REPLY The large turn stayed readable.')
  session.append('step/end', { turn: 3, step: 1 })
  session.append('turn/end', { turn: 3, reason: { kind: 'completed' } })

  const log = [
    JSON.stringify({
      type: 'session',
      version: SESSION_FORMAT_VERSION,
      id: '{{sessionId}}',
      createdAt: 1700000000000,
      cwd: '{{cwd}}',
      isSeeded: false,
      delegationDepth: 0,
    }),
    ...session.snapshotEvents().map(event => JSON.stringify(event)),
    '',
  ].join('\n')
  return { log, title }
}

const FIXTURE = await createLargeRecordFixture()

async function openSeededSession(page: Page): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill('LARGE_RECORD_OPEN')
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  const deadline = Date.now() + 60_000
  while (await results.count() !== 1) {
    if (Date.now() > deadline) throw new Error('large-record session never appeared in sidebar search')
    await page.waitForTimeout(200)
  }
  await results.click()
}

async function openTrajectorySummary(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Trajectory', exact: true }).click()
  const summary = page.getByRole('button', { name: 'Summary', exact: true })
  if (await summary.count() > 0) await summary.click()
  await page.getByRole('button', { name: /Open in Chat/ }).first().waitFor({ timeout: 30_000 })
}

describe('web e2e: large record histories', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    await seedSession(scaffold, FIXTURE.log, SEED_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser, 900)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
  }, 180_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('keeps Summary previews bounded for large turn payloads', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-large-record-summary'))
    await openTrajectorySummary(page)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    await expect.poll(() => rows.count(), { timeout: 30_000 }).toBe(3)
    const texts = await rows.allTextContents()
    const largeRow = texts.find(value => value.includes('Turn 2'))
    if (largeRow === undefined) throw new Error('Summary did not render the large turn')
    expect(largeRow).toContain(USER_START)
    expect(largeRow).toContain(ASSISTANT_START)
    expect(largeRow.length).toBeLessThan(600)
    expect(largeRow).not.toContain(USER_END)
    expect(largeRow).not.toContain(TOOL_START)
    expect(await page.getByText(USER_END, { exact: false }).count()).toBe(0)
    expect(await page.locator('[data-chat-flow-kind="user"]').count()).toBe(0)
    expect(tripwire.pageErrors).toEqual([])
  })

  it('keeps the large human, Tool, and Assistant payloads inspectable in Chat', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-large-record-chat'))
    await page.getByRole('button', { name: new RegExp(USER_START) }).click()
    await expect.poll(
      () => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'),
      { timeout: 30_000 },
    ).toBe('true')
    const userRow = page.locator('[data-chat-flow-kind="user"]').filter({ hasText: USER_START })
    await userRow.waitFor({ timeout: 60_000 })
    expect(await userRow.textContent()).toContain(USER_END)
    await expect.poll(() => page.getByText(ASSISTANT_END, { exact: false }).count(), { timeout: 60_000 })
      .toBeGreaterThan(0)

    const toolCall = page.locator(`[data-chat-call-id="${String(CALL_ID)}"]`)
    await toolCall.waitFor({ state: 'attached', timeout: 60_000 })
    await expandOwningTurnProcess(page, toolCall)
    await toolCall.waitFor({ state: 'visible', timeout: 30_000 })
    const expand = toolCall.getByRole('button', { expanded: false }).first()
    if (await expand.count() > 0) await expand.click()
    const inspect = toolCall.getByRole('button', { name: 'Inspect', exact: true })
    await inspect.waitFor({ timeout: 30_000 })
    await inspect.click()
    await expect.poll(() => page.getByText(TOOL_END, { exact: false }).count(), { timeout: 30_000 })
      .toBeGreaterThan(0)
    await page.getByRole('button', { name: 'Close details', exact: true }).click()
    expect(tripwire.pageErrors).toEqual([])
  })

  it('continues to the following turn after viewing the large history', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-large-record-followup'))
    await openTrajectorySummary(page)
    await expect.poll(() => page.getByRole('button', { name: /Open in Chat/ }).count(), { timeout: 30_000 }).toBe(3)
    await page.getByRole('button', { name: /LARGE_RECORD_FOLLOWUP/ }).click()
    await expect.poll(
      () => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'),
      { timeout: 30_000 },
    ).toBe('true')
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: 'LARGE_RECORD_FOLLOWUP' }).waitFor({ timeout: 60_000 })
    await page.getByText('LARGE_RECORD_FOLLOWUP_REPLY', { exact: false }).waitFor({ timeout: 30_000 })
    expect(tripwire.pageErrors).toEqual([])
  })
})
