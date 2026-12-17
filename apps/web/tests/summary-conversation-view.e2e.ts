// Browser coverage for Chat as the shipped opening and the summary list inside
// the Trajectory view: selecting a summary row opens Chat at that Turn.
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { createChatScrollFixture } from './chat-scroll-fixture.ts'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

const FIXTURE = await createChatScrollFixture({
  markerPrefix: 'SUMMARY_VIEW',
  title: 'SUMMARY_VIEW short session',
  turns: 5,
})
const SEED_ID = 'summary-conversation-view-web-e2e'

async function openSeededSession(page: Page): Promise<void> {
  const searchButton = page.getByRole('button', { name: 'Search sessions' })
  if (await searchButton.getAttribute('aria-expanded') !== 'true') await searchButton.click()
  await page.getByRole('textbox', { name: 'Search session names', exact: true }).fill(FIXTURE.markers.user(1))
  const results = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
  const deadline = Date.now() + 60_000
  while (await results.count() !== 1) {
    if (Date.now() > deadline) throw new Error('seeded session never appeared in the sidebar search results')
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

describe('web e2e: summary inside trajectory', () => {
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

  it('opens Chat by default and shows the Summary list only inside Trajectory', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-trajectory-default'))
    const chat = page.getByRole('tab', { name: 'Chat', exact: true })
    await chat.waitFor({ timeout: 30_000 })
    expect(await chat.getAttribute('aria-selected')).toBe('true')
    expect(await page.getByRole('tab', { name: 'Summary', exact: true }).count()).toBe(0)
    await page.locator('[data-chat-flow-kind="user"]').first().waitFor({ timeout: 30_000 })

    await openTrajectorySummary(page)
    expect(await page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected')).toBe('false')
    expect(await page.locator('[data-chat-flow-kind="user"]').count()).toBe(0)
    const rows = page.getByRole('button', { name: /Open in Chat/ })
    expect(await rows.count()).toBe(FIXTURE.turns)
    const texts = await rows.allTextContents()
    expect(texts[0]).toContain(`Turn ${FIXTURE.turns}`)
    expect(texts.at(-1)).toContain('Turn 1')
    expect(tripwire.pageErrors).toEqual([])
  })

  it('opens Chat at the chosen turn and keeps Chat selected after reload', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-summary-trajectory-open-turn'))
    await page.getByRole('button', { name: new RegExp(FIXTURE.markers.user(1)) }).click()
    const chatTab = page.getByRole('tab', { name: 'Chat', exact: true })
    await expect.poll(() => chatTab.getAttribute('aria-selected'), { timeout: 15_000 }).toBe('true')
    const userRows = page.locator('[data-chat-flow-kind="user"]')
    await userRows.filter({ hasText: FIXTURE.markers.user(1) }).waitFor({ timeout: 30_000 })
    expect(await userRows.count()).toBe(FIXTURE.turns)

    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await openSeededSession(page)
    await expect.poll(() => page.getByRole('tab', { name: 'Chat', exact: true }).getAttribute('aria-selected'), { timeout: 30_000 }).toBe('true')
    await page.locator('[data-chat-flow-kind="user"]').filter({ hasText: FIXTURE.markers.user(1) }).waitFor({ timeout: 30_000 })
    expect(tripwire.pageErrors).toEqual([])
  })
})
