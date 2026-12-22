import { execSync } from 'child_process'
import { prettyNumber } from '../../lib/format'
import { test, expect, createWallet, fundWallet, prePay } from './utils'

/** The regtest solver serves asset markets only, so a send there never reaches the
 *  solver rail — "falls back to the exit" would pass with the rail deleted. Every
 *  test pins a card that really advertises `arkade:BTC -> onchain:BTC` and asserts
 *  the refusal it provoked: two failing alike would be one test twice. */
const RFQ_KIND = 24859
const RELAY = 'wss://silent-solver.test'
/** On-curve and nobody's: an off-curve key fails at decompression, before any relay is dialled. */
const SOLVER = '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798'
/** Taproot: the swap SDK refuses a non-P2TR payout before dialling any relay. */
const RECIPIENT = 'bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh'
const FUNDED = 5000
const SENT = 2000
/** What leaves: SENT arrives, and the exit's 200-sat output fee (set below) goes on top. */
const SPENT = SENT + 200

const cardWithRelays = (relays: string[]) => ({
  version: 0,
  name: 'e2e-onchain-solver',
  discovery_pubkey: SOLVER,
  transports: { nostr: { relays } },
  markets: [
    {
      base_asset: { id: 'arkade:regtest/slip44:1', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      quote_asset: { id: 'bitcoin:regtest/slip44:1', name: 'Bitcoin', ticker: 'BTC', decimals: 8 },
      fee_bps: 10,
      // Base side off, as beta-solver.card.json has it: `rendezvousOf` bounds
      // against the QUOTE side, so a "0" here is disabled, not broken.
      min_base_amount: '0',
      max_base_amount: '0',
      min_quote_amount: '500',
      max_quote_amount: '1000000',
    },
  ],
})

type Page = Parameters<typeof createWallet>[0]

const pinSolver = (page: Page, relays: string[]) =>
  page.addInitScript((card) => {
    localStorage.setItem('solverCards', JSON.stringify([{ network: 'regtest', label: 'e2e-onchain', card }]))
  }, cardWithRelays(relays))

const routeLog = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    (JSON.parse(localStorage.getItem('logs') ?? '[]') as { msg: string }[])
      .map((l) => l.msg)
      .filter((m) => m.startsWith('onchain send:')),
  )

const expectRoute = async (page: Page, refusal: RegExp) => {
  const log = await routeLog(page)
  const refused = log.find((m) => m.includes('onchain-swap could not quote'))
  expect(refused).toBeDefined()
  expect(refused).toMatch(refusal)
  expect(log).toContain('onchain send: paying via onchain')
}

const fundedWalletOnDetails = async (page: Page, isMobile: boolean) => {
  await createWallet(page)
  await fundWallet(page, FUNDED)
  await prePay(page, RECIPIENT, isMobile, SENT)
  await expect(page.getByTestId('Total')).toContainText(`${prettyNumber(SPENT)} sats`)
}

/** Accept the RFQ publish like a relay but never answer as a solver. The mocked
 * relay uses wss because the client's cached-card gate deliberately rejects
 * insecure relay URLs; the count proves the timeout path received an RFQ. */
const silentSolver = async (page: Page, run: (delivered: () => number) => Promise<void>) => {
  let seen = 0
  await page.routeWebSocket(RELAY, (socket) => {
    socket.onMessage((raw) => {
      const message = JSON.parse(String(raw)) as unknown[]
      if (message[0] === 'REQ') {
        socket.send(JSON.stringify(['EOSE', message[1]]))
      } else if (message[0] === 'EVENT') {
        const event = message[1] as { id: string; kind: number; tags: string[][] }
        if (event.kind === RFQ_KIND && event.tags.some(([name, value]) => name === 'p' && value === SOLVER)) seen++
        socket.send(JSON.stringify(['OK', event.id, true, '']))
      }
    })
  })
  await run(() => seen)
}

test.describe('on-chain send when the solver rail fails', () => {
  // An unset intent fee parses as NaN, which makes Tap to Sign a silent no-op.
  test.beforeAll(() => execSync('docker exec arkd arkd fees intent --onchain-output "200.0"'))
  test.afterAll(() => execSync('docker exec arkd arkd fees clear'))

  test('pays through the collaborative exit when the solver cannot be reached', async ({ page, isMobile }) => {
    await pinSolver(page, ['wss://localhost:9'])
    await fundedWalletOnDetails(page, isMobile)

    await page.getByText('Tap to Sign').click()
    await page.getByTestId('loading-logo').waitFor({ timeout: 10_000 })
    await page.waitForSelector('text=Payment sent', { timeout: 60_000 })

    // The transport's eager subscription usually sees the refused socket first and fails
    // fast (RelayUnavailable); if the RFQ publish wins the race, the publish refusal reports it.
    await expectRoute(page, /lost every relay connection: wss:\/\/localhost:9\/?: connection failed|no relay accepted/)
    await page.getByRole('button', { name: /Sounds good|Tap to go home/ }).click()
    await page.waitForSelector(`text=- ${prettyNumber(SPENT)} sats`, { timeout: 30_000 })
  })

  test('pays through the collaborative exit when the solver never answers', async ({ page, isMobile }) => {
    test.setTimeout(180_000)
    await silentSolver(page, async (delivered) => {
      await pinSolver(page, [RELAY])
      await fundedWalletOnDetails(page, isMobile)

      await page.getByText('Tap to Sign').click()
      await page.getByTestId('loading-logo').waitFor({ timeout: 10_000 })
      // Bounded, not indefinite: the RFQ gives up on its own and the exit pays.
      await page.waitForSelector('text=Payment sent', { timeout: 120_000 })

      expect(delivered()).toBeGreaterThan(0)
      await expectRoute(page, /no solver reply within/)
      await page.getByRole('button', { name: /Sounds good|Tap to go home/ }).click()
      await page.waitForSelector(`text=- ${prettyNumber(SPENT)} sats`, { timeout: 30_000 })
    })
  })

  test('names the failure and offers the retry when the exit fails too', async ({ page, isMobile }) => {
    test.setTimeout(180_000)
    await pinSolver(page, ['wss://localhost:9'])
    await fundedWalletOnDetails(page, isMobile)

    // Offline fails both rails; the spinner must not be where the user is left.
    await page.context().setOffline(true)
    await page.getByText('Tap to Sign').click()

    await expect(page.getByText(/Settlement failed/)).toBeVisible({ timeout: 120_000 })
    await expect(page.getByText('Tap to Sign')).toBeVisible()
    await expect(page.getByTestId('loading-logo')).toHaveCount(0)
    await page.context().setOffline(false)
  })

  test('completes the send the user walked away from, without hijacking the screen', async ({ page, isMobile }) => {
    test.setTimeout(180_000)
    await silentSolver(page, async () => {
      await pinSolver(page, [RELAY])
      await fundedWalletOnDetails(page, isMobile)

      await page.getByText('Tap to Sign').click()
      await page.getByTestId('loading-logo').waitFor({ timeout: 10_000 })
      // #946's window, held open by the RFQ timeout. Funding is committed either
      // way, so the balance must land; a success screen pushed over whatever the
      // user opened next would be a hijack.
      await page.goBack()
      await expect(page.getByTestId('input-amount-max')).toBeVisible({ timeout: 10_000 })

      await expect(page.getByText(`${prettyNumber(FUNDED - SPENT)} sats available`)).toBeVisible({ timeout: 120_000 })
      await expect(page.getByTestId('input-amount-max')).toBeVisible()
    })
  })
})
