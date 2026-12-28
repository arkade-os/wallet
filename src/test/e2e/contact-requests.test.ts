import type { Page } from '@playwright/test'
import {
  createWallet,
  dismissPaymentSuccess,
  expect,
  fundWallet,
  navigateToSettings,
  prepareWalletPage,
  receiveOffchain,
  test,
  waitForWalletPage,
} from './utils'
import { translations } from '../../lib/i18n'

const tr = translations.en
async function openContacts(page: Page) {
  await navigateToSettings(page)
  await page.getByRole('main').getByRole('button', { name: tr.contacts.title }).click()
}
async function myCode(page: Page) {
  await openContacts(page)
  await page.getByRole('button', { name: tr.requests.myCode }).click()
  const code = await page.getByTestId('request-code').innerText()
  await page.getByRole('button', { name: tr.requests.done, exact: true }).click()
  return code
}
async function save(page: Page, name: string, code: string) {
  await page.getByRole('button', { name: tr.contacts.addNew }).click()
  await page.getByTestId('contact-name').fill(name)
  await page.getByTestId('contact-address').fill(code)
  await page.getByRole('button', { name: tr.contacts.save, exact: true }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()
}

test('encrypted contact requests can be declined or reviewed and signed individually', async ({ page, browser }) => {
  test.setTimeout(180000)
  const sender = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] })
  try {
    await prepareWalletPage(sender)
    await createWallet(page)
    await fundWallet(page, 5000)
    await createWallet(sender)
    const senderAddress = await receiveOffchain(sender)
    const payerCode = await myCode(page)
    const senderCode = await myCode(sender)
    await save(page, 'Alex', senderCode)
    await page.locator('.contact-detail-back').click()
    await save(sender, 'Sam', payerCode)
    async function ask(note: string, sats: number) {
      await sender.getByRole('button', { name: tr.requests.ask }).click()
      await sender.getByLabel(tr.requests.amount).fill(String(sats))
      await sender.getByLabel(tr.requests.note).fill(note)
      const send = sender.getByRole('button', { name: tr.requests.send })
      await expect(send).toBeEnabled({ timeout: 15_000 })
      await send.click()
      await expect(sender.getByText(tr.requests.sent)).toBeVisible()
      await sender.getByRole('button', { name: tr.requests.done, exact: true }).click()
      await expect(page.getByText(note, { exact: true })).toBeVisible()
    }
    await ask('Coffee', 600)
    await page.getByRole('button', { name: tr.requests.decline }).click()
    await expect(page.getByText('Coffee', { exact: true })).toHaveCount(0)
    async function pay(note: string, sats: number) {
      await ask(note, sats)
      await page.getByRole('button', { name: tr.requests.review, exact: true }).click()
      await expect(page.locator('input[name="send-address"]')).toHaveValue(senderAddress)
      await expect(page.locator('input[name="send-address"]')).not.toBeEditable()
      await expect(page.locator('input[name="send-amount"]')).not.toBeEditable()
      await expect(page.locator('input[name="send-amount"]')).toHaveValue(String(sats))
      await expect(page.getByText(note, { exact: true })).toBeVisible()
      await expect(page.getByText(tr.requests.checkActivity, { exact: true })).toBeVisible()
      await page.getByText(tr.common.continue, { exact: true }).click()
      await expect(page.getByTestId('primary-amount')).toHaveText(sats === 1 ? '1 sat' : `${sats} sats`)
      await page.getByText(tr.send.tapToSign).click()
      await dismissPaymentSuccess(page)
      await openContacts(page)
      await expect(page.getByRole('article').filter({ hasText: note })).toContainText(tr.requests.paid)
    }
    await pay('Train ticket', 600)
    // The regtest operator accepts ordinary BTC payments below its dust threshold.
    await pay('Tip', 1)
    await expect(page.getByText('Coffee', { exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: tr.requests.review, exact: true })).toHaveCount(0)
    const other = await page.context().newPage()
    try {
      await prepareWalletPage(other)
      await other.goto('/')
      await waitForWalletPage(other)
      await openContacts(other)
      await other.getByRole('button', { name: 'Alex', exact: true }).click()
      await other.getByRole('button', { name: tr.contacts.edit, exact: true }).click()
      await other.getByText(tr.requests.allow).click()
      await other.getByRole('button', { name: tr.contacts.save, exact: true }).click()
      await expect(other.getByRole('heading', { name: 'Alex' })).toBeVisible()
      await expect(other.getByRole('button', { name: tr.requests.ask })).toHaveCount(0)
      await expect(other.getByText(senderAddress, { exact: true }).first()).toBeVisible()
      await expect(page.getByText(tr.requests.setup)).toBeVisible()
      await expect(page.getByText('Train ticket', { exact: true })).toHaveCount(0)
      await expect(page.getByText('Tip', { exact: true })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Alex', exact: true })).toBeVisible()
    } finally {
      await other.close()
    }
  } finally {
    await sender.context().close()
  }
})
