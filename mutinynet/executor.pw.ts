import { writeFileSync } from 'fs'
import { chromium, test, type BrowserContext, type Page } from '@playwright/test'
import {
  dismissPaymentSuccess,
  enableAssets,
  mintAsset,
  navigateHome,
  navigateToSettings,
  pickReceiveFormat,
  readClipboard,
  prepareWalletPage,
  receiveOffchain,
  receiveOnchain,
  waitForWalletPage,
} from '../src/test/e2e/utils'
import { translations } from '../src/lib/i18n'

const tr = translations.en
const APP = process.env.APP_URL ?? 'http://localhost:3002'
const EXECUTOR = 'https://executor.mutinynet.arkade.sh'
const ESPLORA = 'https://mutinynet.com/api'
const PROFILE = process.env.PROFILE
const PHASE = process.env.PHASE ?? 'status'

const NATIVE = {
  '5751418553ab6f12f3996981da51436148c81a366f3b2e94deac7d66f51ce4e2': 'renew (operator alone)',
  '60b756080319b9abc2bb45f1644e3e88ac5be33f0179cc3c39fd6207f62e2b61': 'board (operator alone)',
  d78996bc48dca7d9cc6da69bf2ee8d8feaa521c4aa5998c410e3e9ba2dc69297: 'renew (emulator)',
  '2f8b8761c3d98230cbb170814643f591c29f737c0cf68f600f81920024dccbf8': 'board (emulator)',
} as Record<string, string>

async function open(profile = PROFILE): Promise<{ context: BrowserContext; page: Page }> {
  if (!profile) throw new Error('PROFILE names the browser profile directory of the wallet')
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1920, height: 1080 },
    permissions: ['clipboard-read', 'clipboard-write'],
    reducedMotion: 'reduce',
  })
  context.setDefaultTimeout(30_000)
  const page = context.pages()[0] ?? (await context.newPage())
  page.on('console', (m) => {
    const text = m.text()
    if (m.type() === 'error' || /executor|delegat|emulator|predates/i.test(text)) console.log(`[${m.type()}] ${text}`)
  })
  await prepareWalletPage(page)
  return { context, page }
}

async function seedOf(profile: string): Promise<string> {
  const { context, page } = await open(profile)
  try {
    await page.goto(APP)
    await waitForWalletPage(page, 120_000)
    await navigateToSettings(page)
    await page.getByText(tr.settings.backup, { exact: true }).click()
    await page.getByText(tr.backup.viewRecoveryPhrase).or(page.getByText(tr.backup.viewPrivateKey)).click()
    await page.getByText(tr.backup.confirm, { exact: true }).click()
    return await page.getByTestId('private-key').innerText()
  } finally {
    await context.close()
  }
}

async function delegation(address: string) {
  const res = await fetch(`${EXECUTOR}/v1/delegation?address=${encodeURIComponent(address)}`)
  if (!res.ok) return undefined
  return (await res.json()) as { delegation: { templateId: string; status?: string }; coins?: unknown[] }
}

async function describe(label: string, address: string) {
  const d = await delegation(address)
  const template = d ? (NATIVE[d.delegation.templateId] ?? d.delegation.templateId) : 'NOT REGISTERED'
  console.log(
    `${label}: ${address}\n    template: ${template}  status: ${d?.delegation.status}  coins: ${JSON.stringify(d?.coins ?? [])}`,
  )
  return d
}

async function addresses(page: Page) {
  for (let i = 0; i < 30; i++) {
    const ark = await receiveOffchain(page)
    const btc = await receiveOnchain(page)
    if ((await delegation(ark)) && (await delegation(btc))) return { ark, btc }
    await page.waitForTimeout(2_000)
  }
  return { ark: await receiveOffchain(page), btc: await receiveOnchain(page) }
}

async function report(page: Page) {
  const { ark, btc } = await addresses(page)
  await describe('ark address', ark)
  await describe('btc address', btc)
  const utxos = (await (await fetch(`${ESPLORA}/address/${btc}/utxo`)).json()) as unknown[]
  console.log(`unspent on-chain at btc address: ${JSON.stringify(utxos)}`)
  await navigateHome(page)
  console.log(`balance: ${(await page.getByTestId('main-balance').innerText()).replace(/\s+/g, ' ')}`)
  return { ark, btc }
}

test(PHASE, async () => {
  const seed = PHASE === 'restore' ? await seedOf(process.env.SEED_FROM!) : undefined
  const { context, page } = await open()
  try {
    await page.goto(APP)
    if (PHASE === 'create') {
      await page.getByText(tr.init.createWallet).click()
    } else if (PHASE === 'create-hd') {
      await page.goto(`${APP}/?dev=true`)
      await page.getByText(tr.init.createWallet).first().click()
      await page.getByTestId('toggle-hd-rotation').click()
      await page.getByRole('button', { name: tr.init.createWallet }).last().click()
    } else if (PHASE === 'restore') {
      await page.getByText(tr.init.restoreWallet).click()
      await page.locator('input[name="private-key"]').fill(seed!)
      await page.getByText(tr.common.continue, { exact: true }).click()
    }
    await waitForWalletPage(page, 120_000)

    if (PHASE === 'wait-balance') {
      const want = process.env.AMOUNT!
      await page
        .getByTestId('main-balance')
        .filter({ hasText: want })
        .waitFor({ timeout: 10 * 60_000 })
    }
    if (PHASE === 'send') {
      await navigateHome(page)
      await page.getByText(tr.wallet.send, { exact: true }).click()
      await page.locator('input[name="send-address"]').fill(process.env.TO!)
      const to = process.env.TO!
      if (/^ln/i.test(to)) {
        // a BOLT11 invoice fixes the amount
      } else if (process.env.AMOUNT) await page.locator('input[name="send-amount"]').fill(process.env.AMOUNT)
      else await page.getByTestId('input-amount-max').click()
      await page.getByText(tr.common.continue, { exact: true }).click()
      await page.getByText(tr.send.tapToSign).click({ timeout: 90_000 })
      const sent = page.getByText(tr.send.paymentSent).or(page.getByText(tr.send.paymentOnTheWay))
      await sent.first().waitFor({ timeout: 300_000 })
      console.log(`shown: ${(await sent.first().innerText()).trim()}`)
      if (process.env.STAY_OPEN) await page.waitForTimeout(Number(process.env.STAY_OPEN) * 1000)
      await dismissPaymentSuccess(page).catch(() => undefined)
    }
    if (PHASE === 'invoice') {
      await navigateHome(page)
      await page.getByText(tr.wallet.receive, { exact: true }).click()
      await page.getByText(tr.receive.addAmount).click()
      await page.locator('input[name="receive-amount-sheet"]').fill(process.env.AMOUNT!)
      await page.getByText(tr.receive.setAmount).click()
      await pickReceiveFormat(page, tr.receive.lightningInvoice)
      await page.getByTestId('invoice-address-copy').click()
      writeFileSync(`${PROFILE}-invoice.txt`, await readClipboard(page))
      console.log('invoice written')
      await page.waitForSelector(`text=${tr.transaction.paymentReceived}`, { timeout: 300_000 })
      console.log('shown: payment received')
      await dismissPaymentSuccess(page).catch(() => undefined)
    }
    if (PHASE === 'mint') {
      await enableAssets(page)
      await mintAsset(page, { amount: '1000', name: 'QaCoin', ticker: 'QAC', decimals: 0 })
      console.log('asset minted')
    }
    await report(page)
  } finally {
    await page.screenshot({ path: `${PROFILE}-${PHASE}.png` }).catch(() => undefined)
    await context.close()
  }
})
