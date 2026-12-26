import { ArkAddress, type ExtendedVirtualCoin, type IndexerProvider, type VirtualCoin } from '@arkade-os/sdk'
import { hex } from '@scure/base'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkPayment,
  earlierPayment,
  knownPayment,
  openPayments,
  planPayment,
  refusePayment,
  savePayment,
  sendPayment,
} from '../../../lib/connect/payments'
import { openConnectStore, type ConnectStore } from '../../../lib/connect/store'
import type { AppPayment } from '../../../lib/connect/types'
import { disk, openFakeDatabase } from './fakeDatabase'

vi.mock('@arkade-os/sdk', async (load) => ({ ...(await load<object>()), openDatabase: () => openFakeDatabase() }))

const SECRET = new Uint8Array(32).fill(7)
const NOW = 1_800_000_000_500
const VALID_UNTIL = 1_800_000_060
const TOO_LATE = VALID_UNTIL * 1000 + 15 * 60_000 + 1
const [A, B, TX, OTHER_TX] = ['aa', 'bb', 'cc', 'dd'].map((byte) => byte.repeat(32))

const shop = new ArkAddress(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2), 'tark')
const ADDRESS = shop.encode()
const SCRIPT = hex.encode(shop.pkScript)
const CHANGE = `5120${'0c'.repeat(32)}`

const coin = (txid: string, value: number, over: Partial<VirtualCoin> = {}) =>
  ({ txid, vout: 0, value, script: CHANGE, isSpent: false, ...over }) as ExtendedVirtualCoin
const withAsset = (txid: string, value: number) => coin(txid, value, { assets: [{ assetId: 'usd', amount: 5n }] })

const order = { id: 'order-1', app: 'app-1', address: ADDRESS, amount: 1000, label: 'Coffee', expiresAt: NOW + 60_000 }
const plan = { coins: [coin(A, 700), coin(B, 700)], fee: 0 }
const payment = (over: Partial<AppPayment> = {}): AppPayment => ({
  id: order.id,
  app: order.app,
  address: ADDRESS,
  amount: order.amount,
  fee: 0,
  label: order.label,
  state: 'unknown',
  coins: [
    { txid: A, vout: 0 },
    { txid: B, vout: 0 },
  ],
  validUntil: VALID_UNTIL,
  createdAt: NOW,
  ...over,
})

const indexer = (...known: VirtualCoin[]) => ({
  getVtxos: vi.fn<IndexerProvider['getVtxos']>(async (query) => ({
    vtxos: known.filter(({ txid, vout }) => query?.outpoints?.some((it) => it.txid === txid && it.vout === vout)),
  })),
})
const spentBy = (arkTxId: string) => [
  coin(A, 700, { isSpent: true, arkTxId }),
  coin(B, 700, { isSpent: true, arkTxId }),
]
const paid = coin(TX, 1000, { script: SCRIPT })
const change = coin(TX, 400, { vout: 1 })

const named = (name: string) => Object.assign(new Error('refused'), { name })
const saved = () => openConnectStore(SECRET).read().payments

beforeEach(() => {
  localStorage.clear()
  disk.clear()
  vi.spyOn(Date, 'now').mockReturnValue(NOW)
})

describe('planPayment', () => {
  const pay1000 = async (coins: ExtendedVirtualCoin[], vtxoMinAmount = 330n) => {
    const getSpendableVtxos = vi.fn().mockResolvedValue(coins)
    const chosen = await planPayment({ getSpendableVtxos }, 1000, { dust: 330n, vtxoMinAmount })
    expect(getSpendableVtxos).toHaveBeenCalledExactlyOnceWith({
      withRecoverable: false,
      genericallySpendableOnly: true,
    })
    return chosen && { coins: chosen.coins.map(({ txid }) => txid), fee: chosen.fee }
  }

  it.each([
    ['one coin that fits exactly', [coin(A, 1000), coin(B, 500)], [A], 0],
    ['change that is just big enough', [coin(A, 1330), coin(B, 500)], [A], 0],
    ['a second coin, because the change is too small', [coin(A, 1200), coin(B, 500)], [A, B], 0],
    ['the rest as the fee, because there is no other coin', [coin(A, 1329)], [A], 329],
    ['a coin without assets first', [withAsset(A, 5000), coin(B, 1400)], [B], 0],
    ['two coins rather than one with assets', [withAsset(TX, 5000), coin(A, 1200), coin(B, 500)], [A, B], 0],
    ['a coin with assets, because the others are not enough', [withAsset(A, 5000), coin(B, 600)], [A], 0],
    ['a coin with assets rather than a fee', [withAsset(A, 5000), coin(B, 1100)], [A], 0],
    ['a coin with assets, because there is no other one', [withAsset(A, 1330)], [A], 0],
  ])('takes %s', async (_what, coins, txids, fee) => {
    expect(await pay1000(coins)).toEqual({ coins: txids, fee })
  })

  it.each([
    ['no coins', []],
    ['too little', [coin(A, 600), coin(B, 399)]],
    ['too little change for the assets', [withAsset(A, 1329)]],
    ['no change for the assets', [withAsset(A, 1000)]],
  ])('finds no way to pay with %s', async (_what, coins) => {
    expect(await pay1000(coins)).toBeUndefined()
  })

  it('takes no more coins than the operator accepts in one transaction', async () => {
    const small = Array.from({ length: 200 }, (_, vout) => coin(A, 10, { vout, expiresAt: new Date(NOW) }))
    const chosen = await pay1000([...small, coin(B, 5000)])

    expect(chosen?.coins).toHaveLength(80)
    expect(chosen?.coins).toContain(B)
    expect(await pay1000(small)).toBeUndefined()
  })

  it('keeps small change if the operator accepts it, but not with assets', async () => {
    expect(await pay1000([coin(A, 1001)], 1n)).toEqual({ coins: [A], fee: 0 })
    expect(await pay1000([withAsset(A, 1329)], 1n)).toBeUndefined()
  })
})

describe('refusePayment', () => {
  it.each(['USER_REJECTED', 'INSUFFICIENT_BALANCE', 'PAYMENT_FAILED'] as const)(
    'keeps %s after a restart and an older request with the same id',
    async (refusal) => {
      const store = openConnectStore(SECRET)
      const send = vi.fn().mockResolvedValue(TX)
      const refused = await refusePayment(store, order, refusal)
      expect(refused).toEqual(payment({ state: 'not-sent', coins: [], refusal }))
      expect(await store.flushed()).toEqual([refused])
      store.close()
      localStorage.clear()

      const next = openConnectStore(SECRET)
      expect(await openPayments(next)).toEqual([])
      expect(knownPayment(next.read().payments, order)).toEqual({ is: 'same', payment: refused })
      expect(await refusePayment(next, order, 'PAYMENT_FAILED')).toEqual(refused)
      expect(await sendPayment(next, { send }, order, plan)).toEqual(refused)
      expect(send).not.toHaveBeenCalled()
      expect(saved()).toEqual([refused])
    },
  )

  it('does not turn a payment already under way or sent into a refusal', async () => {
    const store = openConnectStore(SECRET)
    const pending = sendPayment(store, { send: vi.fn().mockResolvedValue(TX) }, order, plan)

    expect((await refusePayment(store, order, 'USER_REJECTED')).state).toBe('sending')
    const sent = await pending
    expect(await refusePayment(store, order, 'USER_REJECTED')).toEqual(sent)
    expect(saved()).toEqual([sent])
  })

  it('rechecks after approval, even before a storage event reaches this tab', async () => {
    const store = openConnectStore(SECRET)
    const send = vi.fn().mockResolvedValue(TX)
    const refused = await refusePayment(openConnectStore(SECRET), order, 'USER_REJECTED')

    expect(await sendPayment(store, { send }, order, plan)).toEqual(refused)
    expect(savePayment(store, payment())).toEqual(refused)
    expect(send).not.toHaveBeenCalled()
    expect((await sendPayment(store, { send }, { ...order, app: 'app-2' }, plan)).state).toBe('sent')
    expect(send).toHaveBeenCalledOnce()
  })

  it('never returns a receipt for a different order with the same id', async () => {
    const store = openConnectStore(SECRET)
    const send = vi.fn().mockResolvedValue(TX)
    const sent = await sendPayment(store, { send }, order, plan)

    await expect(sendPayment(store, { send }, { ...order, amount: 5 }, plan)).rejects.toThrow()
    await expect(refusePayment(store, { ...order, address: 'another' }, 'PAYMENT_FAILED')).rejects.toThrow()
    expect(saved()).toEqual([sent])
    expect(send).toHaveBeenCalledOnce()
  })

  it('does not confirm a refusal before the disk accepts it', async () => {
    const store = openConnectStore(SECRET)
    vi.spyOn(disk, 'set').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })

    await expect(refusePayment(store, order, 'USER_REJECTED')).rejects.toThrow('full')
    expect(await store.flushed()).toEqual([])
    const retried = await refusePayment(store, order, 'PAYMENT_FAILED')
    expect(retried.refusal).toBe('USER_REJECTED')
    expect(await store.flushed()).toEqual([retried])
  })
})

describe('sendPayment', () => {
  it('writes the payment down, then sends exactly what the user has seen', async () => {
    const journal: AppPayment[][] = []
    const send = vi.fn(async () => {
      journal.push(saved())
      return TX
    })

    const sent = await sendPayment(openConnectStore(SECRET), { send }, order, { ...plan, fee: 400 })

    expect(journal).toEqual([[payment({ state: 'sending', fee: 400 })]])
    expect(send).toHaveBeenCalledExactlyOnceWith({
      recipients: [{ address: ADDRESS, amount: 1000 }],
      selectedVtxos: plan.coins,
      validUntil: VALID_UNTIL,
      maxChangeFee: 400,
    })
    expect(sent).toEqual(payment({ state: 'sent', fee: 400, txid: TX }))
    expect(saved()).toEqual([sent])
  })

  it('finds out that the money has left although the service worker did not answer in time', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Send failed: ServiceWorkerTimeoutError'))
    const store = openConnectStore(SECRET)

    const lost = await sendPayment(store, { send }, order, plan)
    expect(lost.state).toBe('unknown')
    const found = savePayment(store, await checkPayment(indexer(...spentBy(TX), paid, change), lost, NOW))

    expect(found).toEqual(payment({ state: 'sent', txid: TX }))
    expect(saved()).toEqual([found])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('finds out that nothing has left', async () => {
    const send = vi.fn().mockRejectedValue(new Error('Send failed: offline'))
    const store = openConnectStore(SECRET)

    const lost = await sendPayment(store, { send }, order, plan)
    const found = savePayment(store, await checkPayment(indexer(...plan.coins), lost, TOO_LATE))

    expect(found.state).toBe('not-sent')
    expect(saved()).toEqual([found])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('sends nothing if the payment cannot be written down', async () => {
    const store = openConnectStore(SECRET)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const send = vi.fn()

    expect((await sendPayment(store, { send }, order, plan)).state).toBe('not-sent')
    expect(send).not.toHaveBeenCalled()
  })

  it('sends nothing if the payment does not reach the disk', async () => {
    vi.spyOn(disk, 'set').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError')
    })
    const send = vi.fn()

    const failed = await sendPayment(openConnectStore(SECRET), { send }, order, plan)

    expect(failed).toEqual(payment({ state: 'not-sent' }))
    expect(saved()).toEqual([failed])
    expect(send).not.toHaveBeenCalled()
  })

  it.each([
    ['locked', (store: ConnectStore) => store.close()],
    ['reset in another tab', () => localStorage.clear()],
  ])('sends nothing if the wallet is %s while the payment goes to the disk', async (_what, stop) => {
    const store = openConnectStore(SECRET)
    const send = vi.fn()
    vi.spyOn(disk, 'set').mockImplementation(() => {
      stop(store)
      return disk
    })

    expect((await sendPayment(store, { send }, order, plan)).state).toBe('not-sent')
    expect(send).not.toHaveBeenCalled()
  })

  it('knows an unfinished payment after a crash that localStorage has not survived', async () => {
    const earlier = payment({ id: 'order-0', state: 'sent', txid: OTHER_TX })
    const store = openConnectStore(SECRET)
    store.update((state) => ({ ...state, payments: [earlier] }))
    const send = async () => {
      localStorage.clear()
      throw new Error('interrupted')
    }
    await sendPayment(store, { send }, order, plan)

    const next = openConnectStore(SECRET)
    expect(await openPayments(next)).toEqual([payment()])
    expect(saved()).toEqual([earlier, payment()])
  })

  it('restores a completed payment even if localStorage only saved the start', async () => {
    const store = openConnectStore(SECRET)
    const send = vi.fn().mockResolvedValue(TX)
    const sent = await sendPayment(store, { send }, order, plan)
    store.update((state) => ({ ...state, payments: [payment({ state: 'sending' })] }))
    const next = openConnectStore(SECRET)

    expect(await openPayments(next)).toEqual([])
    expect(await sendPayment(next, { send }, order, plan)).toEqual(sent)
    expect(send).toHaveBeenCalledOnce()
  })

  it('cancels before submission when an app loses its grant during the flush', async () => {
    const store = openConnectStore(SECRET)
    const controller = new AbortController()
    const send = vi.fn().mockResolvedValue(TX)
    const pending = sendPayment(store, { send }, order, plan, controller.signal)
    controller.abort()

    expect((await pending).state).toBe('not-sent')
    expect(send).not.toHaveBeenCalled()
  })

  it('does not send after the deadline if the disk was slow', async () => {
    const send = vi.fn().mockResolvedValue(TX)
    const pending = sendPayment(openConnectStore(SECRET), { send }, order, plan)
    vi.mocked(Date.now).mockReturnValue(VALID_UNTIL * 1000)

    expect((await pending).state).toBe('not-sent')
    expect(send).not.toHaveBeenCalled()
  })

  it('returns the txid even if the end cannot be written down, and the next start finds an open payment', async () => {
    const send = vi.fn(async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('full', 'QuotaExceededError')
      })
      return TX
    })

    const sent = await sendPayment(openConnectStore(SECRET), { send }, order, plan)
    expect(sent).toEqual(payment({ state: 'sent', txid: TX }))

    vi.mocked(Storage.prototype.setItem).mockRestore()
    expect(await openPayments(openConnectStore(SECRET))).toEqual([payment()])
  })

  it('sends one id of an app only once', async () => {
    const store = openConnectStore(SECRET)
    const send = vi.fn().mockResolvedValueOnce(TX).mockResolvedValueOnce(OTHER_TX)

    const [first, second] = await Promise.all([
      sendPayment(store, { send }, order, plan),
      sendPayment(store, { send }, order, plan),
    ])
    expect(second.state).toBe('sending')
    expect(await sendPayment(store, { send }, order, plan)).toEqual(first)
    expect(send).toHaveBeenCalledTimes(1)

    await sendPayment(store, { send }, { ...order, app: 'app-2' }, plan)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['SendDeadlineExceededError', 'not-sent'],
    ['VtxoReservedError', 'not-sent'],
    ['Error', 'unknown'],
  ])('after a %s the payment is %s', async (name, state) => {
    const send = vi.fn().mockRejectedValue(named(name))

    expect((await sendPayment(openConnectStore(SECRET), { send }, order, plan)).state).toBe(state)
    expect(saved()).toEqual([payment({ state: state as AppPayment['state'] })])
  })
})

describe('checkPayment', () => {
  it.each<[string, AppPayment['state'], VirtualCoin[], number]>([
    ['the coins are unspent and there is time left', 'unknown', plan.coins, TOO_LATE - 1],
    ['the coins are unspent and the time is over', 'not-sent', plan.coins, TOO_LATE],
    ['a coin is missing in the answer', 'unknown', [coin(A, 700)], TOO_LATE],
    ['the answer is empty', 'unknown', [], TOO_LATE],
    ['the coins paid the address', 'sent', [...spentBy(TX), paid, change], NOW],
    ['the payment comes after the change', 'sent', [...spentBy(TX), { ...paid, vout: 1 }, { ...change, vout: 0 }], NOW],
    ['one spent coin is enough', 'sent', [coin(A, 700, { isSpent: true, arkTxId: TX }), paid], NOW],
    ['the coins paid somebody else', 'not-sent', [...spentBy(TX), { ...paid, script: CHANGE }], NOW],
    ['the coins paid another amount', 'not-sent', [...spentBy(TX), { ...paid, value: 999 }], NOW],
    ['the operator has not finished the transaction', 'unknown', spentBy(TX), TOO_LATE],
    ['a batch swap took a coin', 'not-sent', [coin(A, 700, { isSpent: true, settledBy: OTHER_TX })], NOW],
    ['nobody says who spent the coin', 'unknown', [coin(A, 700, { isSpent: true })], TOO_LATE],
  ])('%s: %s', async (_what, state, known, now) => {
    const expected = payment(state === 'sent' ? { state, txid: TX } : { state })

    expect(await checkPayment(indexer(...known), payment(), now)).toEqual(expected)
  })

  it('recognises a payment below dust by the key in its script', async () => {
    const small = coin(TX, 100, { script: hex.encode(shop.subdustPkScript) })

    expect((await checkPayment(indexer(...spentBy(TX), small), payment({ amount: 100 }), NOW)).state).toBe('sent')
  })

  it('knows nothing if the indexer does not answer', async () => {
    const getVtxos = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    expect((await checkPayment({ getVtxos }, payment(), TOO_LATE)).state).toBe('unknown')

    getVtxos.mockResolvedValueOnce({ vtxos: spentBy(TX) })
    expect((await checkPayment({ getVtxos }, payment(), TOO_LATE)).state).toBe('unknown')
  })

  it('asks for a part of many coins', async () => {
    const coins = Array.from({ length: 200 }, (_, vout) => ({ txid: A, vout }))
    const source = indexer(...coins.map(({ vout }) => coin(A, 700, { vout })))

    expect((await checkPayment(source, payment({ coins }), TOO_LATE)).state).toBe('not-sent')
    expect(source.getVtxos.mock.calls[0][0]?.outpoints).toHaveLength(64)
  })
})

describe('savePayment', () => {
  const second = payment({ id: 'order-2' })
  const start = (...payments: AppPayment[]) => {
    const store = openConnectStore(SECRET)
    store.update((state) => ({ ...state, payments }))
    return store
  }

  it('lets one transaction count for one of two payments with the same coins', () => {
    const store = start(payment(), second)

    expect(savePayment(store, { ...second, state: 'sent', txid: TX }).state).toBe('sent')
    expect(savePayment(store, payment({ state: 'sent', txid: TX }))).toEqual(payment({ state: 'not-sent' }))
    expect(saved().map(({ state }) => state)).toEqual(['not-sent', 'sent'])
  })

  it('leaves the transaction to a payment that is being sent right now', () => {
    const store = start(payment(), { ...second, state: 'sending' })

    expect(savePayment(store, payment({ state: 'sent', txid: TX }))).toEqual(payment())
  })

  it('writes down that a payment was sent before the service worker has answered', () => {
    const store = start(payment({ state: 'sending' }))
    const sent = payment({ state: 'sent', txid: TX })

    expect(savePayment(store, sent)).toEqual(sent)
  })

  it('never takes back that a payment was sent, and writes nothing if nothing is new', () => {
    const sent = payment({ state: 'sent', txid: TX })
    const store = start(sent, second)
    const before = store.read()

    expect(savePayment(store, payment({ state: 'not-sent' }))).toEqual(sent)
    expect(savePayment(store, second)).toEqual(second)
    expect(store.read()).toBe(before)
  })
})

it('openPayments returns the payments whose end nobody knows', async () => {
  const store = openConnectStore(SECRET)
  const [sending, unknown, sent] = (['sending', 'unknown', 'sent'] as const).map((state) =>
    payment({ id: state, state }),
  )
  store.update((state) => ({ ...state, payments: [sending, unknown, sent] }))

  expect(await openPayments(store)).toEqual([{ ...sending, state: 'unknown' }, unknown])
  expect(saved()).toEqual([{ ...sending, state: 'unknown' }, unknown, sent])
})

describe('earlierPayment', () => {
  const minutesAgo = (minutes: number, over: Partial<AppPayment> = {}) =>
    payment({ state: 'sent', createdAt: NOW - minutes * 60_000, ...over })
  const find = (...payments: AppPayment[]) => earlierPayment(payments, { ...order, id: 'order-2' }, NOW)

  it.each<[string, Partial<AppPayment>, number]>([
    ['the same payment', {}, 9],
    ['the same payment to an app that is connected again', { app: 'app-2' }, 9],
    ['the same order of an app that is connected again', { app: 'app-2', id: 'order-2' }, 600],
    ['the same id after pairing again with a new address', { app: 'app-2', id: 'order-2', address: 'other' }, 600],
    ['the same open payment of any age and app', { app: 'app-2', state: 'unknown' }, 600],
    ['any open payment of this app', { amount: 5, address: 'tark1other', state: 'unknown' }, 600],
    ['a payment that is being sent', { amount: 5, state: 'sending' }, 1],
  ])('warns about %s', (_what, over, minutes) => {
    expect(find(minutesAgo(minutes, over))).toEqual(minutesAgo(minutes, over))
  })

  it.each<[string, Partial<AppPayment>, number]>([
    ['an old payment', {}, 10],
    ['another amount', { amount: 999 }, 1],
    ['another address', { address: 'tark1other' }, 1],
    ['another open payment of another app', { app: 'app-2', amount: 5, state: 'unknown' }, 1],
    ['a payment that was not sent', { state: 'not-sent' }, 1],
  ])('is silent about %s', (_what, over, minutes) => {
    expect(find(minutesAgo(minutes, over))).toBeUndefined()
  })

  it('prefers the newest one that is the same', () => {
    const newest = minutesAgo(2, { id: 'newest' })

    expect(find(minutesAgo(8), newest, minutesAgo(1, { amount: 5, state: 'unknown' }))).toBe(newest)
  })

  it('prefers an old one that is the same to a newer open payment', () => {
    const same = minutesAgo(20, { state: 'unknown' })

    expect(find(same, minutesAgo(15, { amount: 5, state: 'unknown' }))).toBe(same)
  })
})

it('knownPayment tells a repeated request from a changed one', () => {
  const journal = [payment()]

  expect(knownPayment(journal, order)).toEqual({ is: 'same', payment: payment() })
  expect(knownPayment(journal, { ...order, amount: 1001 })).toEqual({ is: 'changed' })
  expect(knownPayment(journal, { ...order, address: 'tark1other' })).toEqual({ is: 'changed' })
  expect(knownPayment(journal, { ...order, id: 'order-2' })).toEqual({ is: 'new' })
  expect(knownPayment(journal, { ...order, app: 'app-2' })).toEqual({ is: 'new' })
})
