import { describe, it, expect, beforeEach, vi } from 'vitest'
import { LNURL_WATERMARKS_STORAGE_KEY } from '../../lib/storageKeys'
import { readWalletFromStorage, saveWalletToStorage } from '../../lib/storage'
import { syncPayments, type LnurlPaymentStore, type StoredPayment } from '@arkade-os/lnurl-client'
import { TxType, type ArkTransaction } from '@arkade-os/sdk'
import {
  clearLnurlPaymentsForReset,
  createLnurlActivityResolver,
  createLnurlPaymentRepository,
} from '../../lib/lnurlPaymentRepository'

const SERVER_A = 'https://lnurl-a.test'
const SERVER_B = 'https://lnurl-b.test'
const ALICE = 'alice@example.com'
const BOB = 'bob@example.com'

const makePayment = (identifier: string, baseUrl = SERVER_A, extra: Partial<StoredPayment> = {}): StoredPayment => ({
  key: `${baseUrl}|${identifier}`,
  baseUrl,
  domain: 'example.com',
  lightningAddress: ALICE,
  handle: 'alice',
  identifier,
  kind: 'bolt11',
  settled: true,
  amountMsat: 21000,
  createdAt: 1700000000,
  settledAt: 1700000060,
  swapId: null,
  paymentReference: null,
  payoutReference: null,
  preimage: null,
  paymentOption: null,
  covenantScript: null,
  ...extra,
})

const makeTx = (arkTxid: string): ArkTransaction => ({
  key: { boardingTxid: '', commitmentTxid: '', arkTxid },
  type: TxType.TxReceived,
  amount: 42,
  settled: true,
  createdAt: 1700000060,
})

const createMemoryStore = (): LnurlPaymentStore => {
  let records: StoredPayment[] = []
  return {
    read: async () => [...records],
    write: async (next) => {
      const byKey = new Map(records.map((record) => [record.key, record]))
      for (const record of next) byKey.set(record.key, record)
      records = [...byKey.values()]
    },
    clear: async () => {
      records = []
    },
  }
}

describe('lnurl watermarks', () => {
  beforeEach(() => localStorage.clear())

  it('keeps cursors under the key existing wallets already use, and reset purges it', async () => {
    localStorage.setItem(LNURL_WATERMARKS_STORAGE_KEY, JSON.stringify({ [`${SERVER_A}|${ALICE}`]: 42 }))
    const repository = createLnurlPaymentRepository(createMemoryStore())

    expect(await repository.readWatermark(SERVER_A, ALICE)).toBe(42)
    await repository.writeWatermark(SERVER_B, BOB, 7)
    expect(JSON.parse(localStorage.getItem(LNURL_WATERMARKS_STORAGE_KEY)!)).toEqual({
      [`${SERVER_A}|${ALICE}`]: 42,
      [`${SERVER_B}|${BOB}`]: 7,
    })

    await clearLnurlPaymentsForReset(repository)
    expect(localStorage.getItem(LNURL_WATERMARKS_STORAGE_KEY)).toBeNull()
  })

  it.each(['writesSettled', 'clear', 'failed clear'] as const)(
    'keeps history after a veto during %s',
    async (phase) => {
      const repository = createLnurlPaymentRepository(createMemoryStore())
      const old = makePayment('old', SERVER_A, { preimage: '42'.repeat(32) })
      saveWalletToStorage({ nextRollover: 1, pubkey: 'original' })
      const wallet = readWalletFromStorage()
      await repository.upsert([old])
      await repository.writeWatermark(SERVER_A, ALICE, 42)
      const method = phase === 'failed clear' ? 'clear' : phase
      const finish = repository[method]
      let pending = false
      repository[method] = async () => {
        await finish()
        if (phase === 'failed clear') throw new Error('purge failed')
        pending = true
      }

      await expect(
        clearLnurlPaymentsForReset(repository, () => {
          if (pending) throw new Error('pending payment')
        }),
      ).rejects.toThrow(phase === 'failed clear' ? 'purge failed' : 'pending payment')
      expect(readWalletFromStorage()).toEqual(wallet)
      expect(repository.writesClosed()).toBe(false)
      expect(await repository.readWatermark(SERVER_A, ALICE)).toBe(42)
      await repository.upsert([makePayment('new')])
      expect(await repository.all()).toEqual([old, makePayment('new')])
    },
  )

  it.each(['payments', 'cursor'])('keeps the veto and resyncs when restoring the %s fails', async (part) => {
    const repository = createLnurlPaymentRepository(createMemoryStore())
    saveWalletToStorage({ nextRollover: 1, pubkey: 'original' })
    const owner = readWalletFromStorage()
    const old = makePayment('old')
    await repository.upsert([old])
    await repository.writeWatermark(SERVER_A, ALICE, old.createdAt + 1)
    const veto = new Error('pending payment')
    const failure = new Error('storage full')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const write = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (part === 'cursor' && key === LNURL_WATERMARKS_STORAGE_KEY) throw failure
      write.call(this, key, value)
    })
    if (part === 'payments') vi.spyOn(repository, 'upsert').mockRejectedValueOnce(failure)
    try {
      await expect(
        clearLnurlPaymentsForReset(repository, () => {
          if (localStorage.getItem(LNURL_WATERMARKS_STORAGE_KEY) === null) throw veto
        }),
      ).rejects.toBe(veto)
      expect(log).toHaveBeenCalledWith(expect.stringContaining('LNURL'), failure)
    } finally {
      spy.mockRestore()
      log.mockRestore()
    }
    expect(readWalletFromStorage()).toEqual(owner)
    expect(repository.writesClosed()).toBe(false)
    expect(await repository.all()).toEqual(part === 'payments' ? [] : [old])
    expect(await repository.readWatermark(SERVER_A, ALICE)).toBeUndefined()
    const source = { handle: old.handle, domain: old.domain, lightningAddress: ALICE }
    const entry = { ...old, kind: 'bolt11' as const, paymentHash: old.identifier, pr: 'invoice' }
    const result = await syncPayments([{ ...source, baseUrl: SERVER_A, token: 'test' }], {
      store: repository,
      client: () => ({
        listPayments: async (_, __, opts) => ({
          source,
          payments: (opts?.since ?? 0) <= old.createdAt ? [entry] : [],
          nextSince: old.createdAt + 1,
        }),
      }),
    })
    expect(result).toEqual({ synced: 1, failures: [] })
    expect(await repository.all()).toEqual([old])
    expect(await repository.readWatermark(SERVER_A, ALICE)).toBe(old.createdAt + 1)
  })

  it('restores the installation ID if the wallet write fails after the purge', async () => {
    const repository = createLnurlPaymentRepository(createMemoryStore())
    saveWalletToStorage({ nextRollover: 1, pubkey: 'original' })
    const owner = readWalletFromStorage()
    const payment = makePayment('old')
    await repository.upsert([payment])
    const write = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === 'wallet') throw new Error('storage full')
      write.call(this, key, value)
    })
    try {
      await expect(clearLnurlPaymentsForReset(repository, () => {})).rejects.toThrow('storage full')
    } finally {
      spy.mockRestore()
    }
    expect(readWalletFromStorage()).toEqual(owner)
    expect(repository.writesClosed()).toBe(false)
    expect(await repository.all()).toEqual([payment])
  })

  it('does not restore old records over a same-key restore during cleanup', async () => {
    const repository = createLnurlPaymentRepository(createMemoryStore())
    const wallet = { nextRollover: 1, pubkey: 'original' }
    saveWalletToStorage(wallet)
    const original = readWalletFromStorage()
    await repository.upsert([makePayment('old')])
    await repository.writeWatermark(SERVER_A, ALICE, 42)
    const clear = repository.clear
    repository.clear = async () => {
      await clear()
      localStorage.clear()
      saveWalletToStorage(wallet)
    }
    await expect(clearLnurlPaymentsForReset(repository, () => {})).rejects.toThrow()
    expect(readWalletFromStorage()?.instanceId).not.toBe(original?.instanceId)
    await repository.upsert([makePayment('stale')])
    await repository.writeWatermark(SERVER_A, ALICE, 43)
    expect(await repository.readWatermark(SERVER_A, ALICE)).toBeUndefined()
    expect(await repository.all()).toEqual([])
  })
})

describe('createLnurlActivityResolver', () => {
  it('picks up records written after the first history load', async () => {
    const repository = createLnurlPaymentRepository(createMemoryStore())
    const resolver = createLnurlActivityResolver(repository)
    await resolver.prepare?.()
    expect(resolver.resolve(makeTx('txid-late'))).toBeUndefined()

    await repository.upsert([
      makePayment('verify-late', SERVER_A, { kind: 'destination', payoutReference: 'txid-late' }),
    ])
    await resolver.prepare?.()

    expect(resolver.resolve(makeTx('txid-late'))).toEqual([
      expect.objectContaining({ metadata: expect.objectContaining({ lightningAddress: ALICE }) }),
    ])
  })
})
