import { randomBytes } from 'node:crypto'
import {
  pairingLink,
  pairWallet,
  relayBus,
  reviewMessage,
  verifySignature,
  walletLink,
  type Connection,
  type MessageParams,
  type Payment,
} from '@arkade-os/connect'
import { ArkAddress, RestIndexerProvider, RestOperatorProvider, SingleKey, toXOnlySignerHex } from '@arkade-os/sdk'
import type { Page } from '@playwright/test'
import { hex } from '@scure/base'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { translations } from '../../lib/i18n'
import { createWallet, expect, fundWallet, navigateToSettings, test, waitForWalletPage } from './utils'

const tr = translations.en.connect
const operator = 'http://localhost:7070'
const relay = 'ws://localhost:7777'
const shop = 'Regtest Shop'
const prefix = 'regtest-shop-v1'
const randomId = () => randomBytes(16).toString('hex')

test.describe.configure({ timeout: 120_000 })
// A trace would retain the pairing link and its private nonce.
test.use({ trace: 'off', navigationTimeout: 60_000 })

test('a same-tab Connect link explains that the feature is off on a new wallet', async ({ page }) => {
  const { link } = await createApp()
  await createWallet(page)
  await navigateToSettings(page)
  await expect(page.getByText(tr.apps, { exact: true })).toHaveCount(0)
  const url = walletLink(link, `${new URL(page.url()).origin}/#%s`)
  await page.evaluate((href) => location.assign(href), url)
  await expect(page.getByRole('heading', { name: tr.offTitle })).toBeVisible({ timeout: 30_000 })
  expect(new URL(page.url()).hash.length).toBe(0)
  await expect(page.getByText(tr.nothingConnected)).toBeVisible()
  await expect(page.getByRole('button', { name: tr.connect, exact: true })).toHaveCount(0)
})

test('Connect pairs, signs, pays once across a reload, remembers a decline and revokes access', async ({ page }) => {
  const { link, secret, recipient } = await createApp()
  await createWallet(page)
  const funded = await fundWallet(page)
  const startedAt = Date.now()
  const url = walletLink(link, `${new URL(page.url()).origin}/?dev=true#%s`)
  await Promise.all([page.waitForEvent('domcontentloaded'), page.evaluate((href) => location.assign(href), url)])
  await expect(page.getByRole('heading', { name: tr.askTitle })).toBeVisible({ timeout: 30_000 })
  expect(new URL(page.url()).hash.length).toBe(0)
  await expect(page.getByText(shop).filter({ visible: true })).toBeVisible()
  await expect(page.getByText(tr.abilityBalance)).toBeVisible()
  await expect(page.getByText(tr.abilityPay)).toBeVisible()
  await expect(page.getByRole('listitem').filter({ hasText: tr.abilitySign })).toContainText(prefix)
  await page.getByRole('button', { name: tr.connect, exact: true }).click()
  await expect(page.getByRole('heading', { name: tr.checkTitle })).toBeVisible()

  const bus = relayBus([relay])
  let app: Connection | undefined
  try {
    app = await pairWallet(bus, secret, link, startedAt, async ({ arkade }) =>
      page.getByText(arkade.payoutAddress, { exact: true }).isVisible(),
    )
    await page.getByRole('button', { name: tr.done, exact: true }).click()
    await waitForWalletPage(page)
    expect((await app.balance()).available).toBe(funded)

    const message: MessageParams = { fields: [{ name: 'orderNumber', type: 'uint', size: 2, value: '513' }] }
    const review = reviewMessage(prefix, message)
    const [signed] = await Promise.all([app.signMessage(message), approveSignature(page, review)])
    expect(signed.digest).toBe(review.digest)
    expect(verifySignature(app.info.arkade.key, review.digest, signed.signature)).toBe(true)

    const address = recipient.encode()
    const first = { address, amount: 600, id: randomId() }
    const declined = { address, amount: 700, id: randomId() }
    const pending = { address, amount: 800, id: randomId() }
    const [txid] = await Promise.all([app.pay(first), approve(page, first)])
    await expectReceipts(recipient, [{ txid, value: first.amount }])

    await Promise.all([expect(app.pay(declined)).rejects.toMatchObject({ code: 'USER_REJECTED' }), decline(page)])
    const [afterReload] = await Promise.all([app.pay(pending), approve(page, pending, true)])
    expect(await app.pay(pending)).toBe(afterReload)
    await expect(app.pay(declined)).rejects.toMatchObject({ code: 'USER_REJECTED' })
    await expectReceipts(recipient, [
      { txid, value: first.amount },
      { txid: afterReload, value: pending.amount },
    ])
    expect((await app.balance()).available).toBe(funded - first.amount - pending.amount)

    await navigateToSettings(page)
    await page.getByText(tr.apps, { exact: true }).click()
    await page.getByRole('button', { name: shop }).click()
    await page.getByRole('button', { name: tr.disconnect, exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: tr.disconnect, exact: true }).click()
    await expect(page.getByTestId('app').getByText(tr.disconnected)).toBeVisible()
    await expect(app.balance()).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  } finally {
    app?.close()
    bus.close()
  }
})

async function createApp() {
  const { network, signerPubkey } = await new RestOperatorProvider(operator).getInfo()
  expect(network).toBe('regtest')
  const operatorPubkey = toXOnlySignerHex(signerPubkey)
  const secret = generateSecretKey()
  const link = pairingLink({
    name: shop,
    pubkey: getPublicKey(secret),
    state: randomId(),
    relays: [relay],
    request_methods: ['get_info', 'get_balance', 'ark_pay', 'ark_sign_message'],
    metadata: { arkade: { network, operatorPubkey, prefix } },
  })
  const recipient = new ArkAddress(
    hex.decode(operatorPubkey),
    await SingleKey.fromRandomBytes().xOnlyPublicKey(),
    'tark',
  )
  return { link, secret, recipient }
}

async function decline(page: Page) {
  await page.getByRole('button', { name: tr.review }).click()
  await page.getByRole('dialog').getByRole('button', { name: tr.decline }).click()
}

async function approveSignature(page: Page, review: ReturnType<typeof reviewMessage>) {
  await page.getByRole('button', { name: tr.review }).click()
  const sheet = page.getByRole('dialog')
  await expect(sheet.getByText(tr.signTitle, { exact: true })).toBeVisible()
  await expect(sheet.getByText(prefix).filter({ visible: true })).toBeVisible()
  const [field] = review.fields
  const entry = sheet.getByRole('listitem').filter({ hasText: field.name })
  await expect(entry.getByText(field.value, { exact: true })).toBeVisible()
  await sheet.getByText(tr.exactData, { exact: true }).click()
  for (const [label, expected] of [
    [tr.exactMessage, review.preimage],
    ['SHA-256', review.digest],
  ]) {
    const value = sheet.locator('dl > div').filter({ hasText: label }).locator('dd')
    await value.scrollIntoViewIfNeeded()
    await expect(value).toBeInViewport()
    await expect(value).toHaveText(expected)
  }
  await sheet.getByRole('button', { name: tr.sign, exact: true }).click()
  await expect(sheet.getByText(tr.signed, { exact: true })).toBeVisible()
  await sheet.getByRole('button', { name: tr.done, exact: true }).click()
}

async function approve(page: Page, payment: Payment, reload = false) {
  const review = page.getByRole('button', { name: tr.review })
  if (reload) {
    await expect(review).toBeVisible()
    await page.reload()
    await waitForWalletPage(page)
  }
  await review.click()
  const sheet = page.getByRole('dialog')
  await expect.poll(() => sheet.getByText(payment.address, { exact: true }).isVisible()).toBe(true)
  await sheet.getByText(tr.details, { exact: true }).scrollIntoViewIfNeeded()
  const amount = `${payment.amount} sats`
  await sheet.getByRole('button', { name: tr.pay.replace('{amount}', amount), exact: true }).click()
  await expect(sheet.getByText(tr.paid.replace('{amount}', amount))).toBeVisible({ timeout: 30_000 })
  await sheet.getByRole('button', { name: tr.done, exact: true }).click()
}

async function expectReceipts(recipient: ArkAddress, expected: { txid: string; value: number }[]) {
  const indexer = new RestIndexerProvider(operator)
  await expect
    .poll(async () => {
      const { vtxos } = await indexer.getVtxos({ scripts: [hex.encode(recipient.pkScript)] })
      return vtxos.map(({ txid, value }) => ({ txid, value })).sort((a, b) => a.value - b.value)
    })
    .toEqual(expected)
}
