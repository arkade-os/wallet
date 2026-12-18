import { beforeEach, expect, it } from 'vitest'
import { readAssetPayment, storeAssetPayment, UnreadableAssetPayment } from '../../lib/pendingAssetPayment'

const pending = {
  quoteId: 'quote-1',
  arkAddress: 'original-recipient',
  assetId: 'asset',
  amount: '500',
  payAmountSats: '1000',
}

beforeEach(() => {
  localStorage.clear()
})

it.each(['{', '{}'])('names the storage key it refuses to read, for corrupt state %s', (raw) => {
  storeAssetPayment('sender', 'network', pending)
  const stored = localStorage.key(0)!
  localStorage.setItem(stored, raw)
  let refusal: unknown
  try {
    readAssetPayment('sender', 'network')
  } catch (error) {
    refusal = error
  }
  expect(refusal).toBeInstanceOf(UnreadableAssetPayment)
  expect(refusal).toHaveProperty('key', stored)
  expect(refusal).toHaveProperty('message', 'Stored asset payment is unreadable; refusing a new payment')
})
