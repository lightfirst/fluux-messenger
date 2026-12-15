import { expect, test, type Page } from '@playwright/test'
import type { chatStore } from '@fluux/sdk/stores'
import { bootDemo } from './harness/demoBoot'

const ava = ['ava@fluux.chat', 'Ava Martinez'] as const
const emma = ['emma@fluux.chat', 'Emma Wilson'] as const
const james = ['james@fluux.chat', 'James Chen'] as const
const prefix = '[ChatOpenTiming] '

type DemoWindow = Window & {
  __demoClient: { stopAnimation(): void }
  __chatStore: typeof chatStore
}

type Timing = {
  session: string
  open: number
  chat: number
  entry: string
  clickTimeMs: number
  outcome: string
  headerMs: number | null
  firstContentMs: number | null
  cacheMs: number | null
  readContextMs: number | null
  archiveMs: number | null
  archivePending: boolean
  renderMs: number | null
}

const row = (page: Page, id: string) => page.getByRole('complementary').locator(`[data-conv-id="${id}"]`)

async function boot(page: Page) {
  const lines: string[] = []
  page.on('console', message => {
    const text = message.text()
    if (text.startsWith(prefix)) lines.push(text.slice(prefix.length))
  })
  await page.addInitScript(() => localStorage.setItem('i18nextLng', 'en'))
  await bootDemo(page, '/demo.html?tutorial=false&chatOpenTiming=1')
  await page.evaluate(() => (window as DemoWindow).__demoClient.stopAnimation())
  await page.evaluate(id => { window.location.hash = `/messages/${encodeURIComponent(id)}` }, emma[0])
  await expect(page.getByRole('main').getByRole('heading', { name: emma[1], exact: true })).toBeVisible()
  for (const [id] of [ava, james]) {
    await row(page, id).click({ button: 'right' })
    await page.getByRole('button', { name: 'Pin chat', exact: true }).click()
  }
  return lines
}

async function open(page: Page, [id, name]: readonly [string, string], source = 'sidebar') {
  const pin = source === 'pin-bar' ? page.getByTestId('pinned-chips').locator(`[data-pin-jid="${id}"]`) : row(page, id)
  await pin.click()
  const main = page.getByRole('main')
  await expect(main.getByRole('heading', { name, exact: true })).toBeVisible()
  await expect(main.locator('[data-message-id]').first()).toBeVisible()
}

test('reports visible direct chat opens with only a session-local label and timings', async ({ page, browser }) => {
  // Dev timing decision: compare two pins without revealing their names or message contents.
  const lines = await boot(page)
  await open(page, ava)
  await open(page, james, 'pin-bar')
  await open(page, ava)
  await expect.poll(() => lines.length).toBe(3)
  const logs = lines.map(line => JSON.parse(line) as Timing)
  expect(logs.map(record => [record.open, record.chat, record.entry, record.outcome])).toEqual([
    [1, 1, 'sidebar', 'shown'], [2, 2, 'pin-bar', 'shown'], [3, 1, 'sidebar', 'shown'],
  ])
  for (const log of logs) {
    expect(log).toEqual({
      session: logs[0].session, open: expect.any(Number), chat: expect.any(Number), entry: expect.any(String),
      clickTimeMs: expect.any(Number), outcome: 'shown', headerMs: expect.any(Number),
      firstContentMs: expect.any(Number), cacheMs: expect.any(Number), renderMs: expect.any(Number),
      readContextMs: null, archiveMs: null, archivePending: false,
    })
    expect(log.session).toMatch(/^[a-f0-9-]{36}$/)
    expect(log.headerMs!).toBeGreaterThanOrEqual(0)
    expect(log.firstContentMs!).toBeGreaterThanOrEqual(log.headerMs!)
    expect(log.renderMs!).toBeLessThanOrEqual(log.firstContentMs!)
    expect(log.cacheMs!).toBeGreaterThanOrEqual(0)
  }

  const next = await browser.newPage()
  try {
    const nextLines = await boot(next)
    await open(next, james)
    await expect.poll(() => nextLines.length).toBe(1)
    const newSession = JSON.parse(nextLines[0]) as Timing
    expect(newSession.chat).toBe(1)
    expect(newSession.session).not.toBe(logs[0].session)
  } finally {
    await next.close()
  }
})

test('does not present a repeated or superseded pinned open as a completed one', async ({ page }) => {
  // The comparison must not assign late cache completion or the previous view to a new pin.
  const lines = await boot(page)
  await open(page, ava)
  await expect.poll(() => lines.length).toBe(1)
  const hold = await page.evaluateHandle(id => {
    const store = (window as DemoWindow).__chatStore
    const { loadMessagesFromCache, activateConversation } = store.getState()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const opens: Promise<void>[] = []
    store.setState({
      loadMessagesFromCache: async (target, options) => {
        if (target === id) await gate
        return loadMessagesFromCache(target, options)
      },
      activateConversation: target => {
        const opening = activateConversation(target)
        if (target === id) opens.push(opening)
        return opening
      },
    })
    return { release: async () => {
      store.setState({ loadMessagesFromCache, activateConversation })
      release()
      await Promise.all(opens)
    } }
  }, james[0])
  try {
    await row(page, james[0]).click()
    await expect.poll(() => page.evaluate(() => (window as DemoWindow).__chatStore.getState().activationTarget)).toBe(james[0])
    await row(page, james[0]).click()
    await open(page, emma)
    await expect.poll(() => lines.length).toBe(2)
    const logs = lines.map(line => JSON.parse(line) as Timing)
    expect(logs.map(record => [record.chat, record.outcome])).toEqual([[1, 'shown'], [2, 'superseded']])
    expect(logs[1]).toMatchObject({ headerMs: null, firstContentMs: null, renderMs: null })
  } finally {
    await hold.evaluate(value => value.release())
    await hold.dispose()
  }
  await expect(page.getByRole('main').getByRole('heading', { name: emma[1], exact: true })).toBeVisible()
  await open(page, james)
  await expect.poll(() => lines.length).toBe(3)
  expect(JSON.parse(lines[2])).toMatchObject({ open: 3, chat: 2, outcome: 'shown' })
})
