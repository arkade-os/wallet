import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExtendedVirtualCoin, Identity } from '@arkade-os/sdk'
import { TaxiError } from '@arkade-taxi/client'
import { CollectSent } from '@arkade-taxi/client/wallet'
import {
  COLLECT_ATTEMPTS,
  COLLECT_CAP_BACKOFF_MS,
  COLLECT_JOURNAL,
  COLLECT_MAX_RETRY_MS,
  COLLECT_ORPHAN_MS,
  COLLECT_RETRY_MS,
  HeldCollectQueue,
  collectReservations,
  type HeldCollectOptions,
  type HeldEntry,
} from '../../lib/heldCollect'
import { readTaxiInputReservations } from '../../lib/taxiInputReservations'

// Real coins need real tapscripts; the client's own tests cover which coins carry an entry out.
vi.mock('@arkade-taxi/client/wallet', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@arkade-taxi/client/wallet')>()),
  heldCoin: (held: HeldEntry, coins: ExtendedVirtualCoin[]) =>
    [...coins].sort((a, b) => a.value - b.value).find((coin) => coin.value >= Number(held.neededSats)),
}))

const SERVER = 'http://arkd.test'
const TAXI = 'https://taxi.test'
const KEY = `${TAXI} t1`
const ID = `taxi-collect:${KEY}`
const RELEASE = 'ee'.repeat(32)
const coin = (fill: string, value: number) => ({ txid: fill.repeat(32), vout: 0, value }) as ExtendedVirtualCoin
const A = coin('aa', 1_000)
const B = coin('bb', 2_000)
const pointOf = ({ txid, vout }: { txid: string; vout: number }) => ({ txid, vout })
const keyOf = ({ txid, vout }: { txid: string; vout: number }) => `${txid}:${vout}`

const held = (over: Partial<HeldEntry> = {}): HeldEntry => ({
  transferId: 't1',
  owner: 'sender',
  ownerKey: '07'.repeat(32),
  state: 'held',
  owedSats: '100',
  fareSats: '0',
  neededSats: '500',
  collectable: true,
  expiresAt: 2_000_000_000,
  updatedAt: 1,
  ...over,
})

/** One browser profile: its localStorage journal, the worker's durable holds and the indexer's view. */
const browser = () => {
  const holds = new Map<string, string[]>()
  const spent = new Set<string>()
  const vtxos = (outpoints: readonly { txid: string; vout: number }[]) =>
    outpoints.map((outpoint) => ({ ...pointOf(outpoint), isSpent: spent.has(keyOf(outpoint)) }))
  const wallet = {
    identity: { xOnlyPublicKey: async () => new Uint8Array(32).fill(7) },
    getArkadeReader: async () => ({
      getVtxos: async ({ outpoints }: { outpoints: { txid: string; vout: number }[] }) => ({ vtxos: vtxos(outpoints) }),
    }),
    getContractManager: async () => ({
      refreshOutpoints: async () => {},
      getStoredContractsWithVtxos: async () => [{ vtxos: vtxos([A, B]) }],
    }),
    reserveVtxos: async (outpoints: { txid: string; vout: number }[], id: string) => {
      holds.set(id, outpoints.map(keyOf))
      return { release: async () => void holds.delete(id) }
    },
  } as unknown as Parameters<typeof collectReservations>[0]
  const isHeld = (c: ExtendedVirtualCoin) => [...holds.values()].some((held) => held.includes(keyOf(c)))
  // The activity store every tab reads, where a collect records its release.
  const released = new Set<string>()
  return { wallet, holds, spent, isHeld, released }
}

/** A navigator lock: one holder at a time, released when its run settles. */
const mutex = () => {
  let tail = Promise.resolve()
  return (run: () => Promise<void>) => {
    const next = tail.then(run)
    tail = next.catch(() => {})
    return next
  }
}

const tab = (
  profile: ReturnType<typeof browser>,
  collect: HeldCollectOptions['collect'],
  over: Partial<HeldCollectOptions> = {},
) => {
  const queue = new HeldCollectQueue({
    identity: profile.wallet.identity as Identity,
    allowed: () => true,
    getCoins: async () => [A, B].filter((c) => !profile.isHeld(c) && !profile.spent.has(keyOf(c))),
    findCoin: async (outpoint) => [A, B].find((c) => keyOf(c) === keyOf(outpoint) && !profile.spent.has(keyOf(c))),
    coordinate: mutex(),
    reservations: collectReservations(profile.wallet, 'regtest', SERVER),
    collect,
    collected: (key) => profile.released.has(key),
    onCollected: (url, entry) => void profile.released.add(`${url} ${entry.transferId}`),
    ...over,
  })
  queue.setActive(true)
  return queue
}

const journal = (profile: ReturnType<typeof browser>) =>
  readTaxiInputReservations(profile.wallet, 'regtest', SERVER, COLLECT_JOURNAL)
const kept = async (profile: ReturnType<typeof browser>, c: ExtendedVirtualCoin) => {
  expect(await journal(profile)).toEqual([{ id: ID, outpoints: [pointOf(c)], phase: 'submitting' }])
  expect(profile.holds.get(ID)).toEqual([keyOf(c)])
}
const freed = async (profile: ReturnType<typeof browser>) => {
  await vi.waitFor(async () => expect(await journal(profile)).toEqual([]))
  expect(profile.holds.size).toBe(0)
}
const sent = () => new CollectSent(new TaxiError('NETWORK_ERROR', 'taxi: lost'))
const refused = (code: string) => new TaxiError(code, `taxi: ${code}`)
const calls = (collect: ReturnType<typeof vi.fn>) => collect.mock.calls.length
const coinOf = (collect: ReturnType<typeof vi.fn>, call: number) => collect.mock.calls[call][2]

describe('collecting what a Taxi holds for this wallet', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  })
  afterEach(() => vi.useRealTimers())

  it('collects a free entry with the smallest coin that carries it, held from before the call until spent', async () => {
    const profile = browser()
    const onCollected = vi.fn()
    const collect = vi.fn(async () => {
      await kept(profile, A)
      profile.spent.add(keyOf(A))
      return RELEASE
    })
    tab(profile, collect, { onCollected }).update(TAXI, [held()])

    await vi.waitFor(() => expect(onCollected).toHaveBeenCalledWith(TAXI, held(), RELEASE))
    expect(collect).toHaveBeenCalledWith(TAXI, held(), A, expect.anything())
    await freed(profile)
  })

  it('collects an entry with a fare only on a tap', async () => {
    const profile = browser()
    const collect = vi.fn(async () => RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held({ fareSats: '10' })])

    await vi.waitFor(() => expect(queue.snapshot().held.get(KEY)).toMatchObject({ coin: true, busy: false }))
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(collect).not.toHaveBeenCalled()
    queue.collect(KEY, held({ fareSats: '10' }))
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
  })

  it('ignores a tap on a fare the Taxi has changed since it was shown', async () => {
    const profile = browser()
    const collect = vi.fn(async () => RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held({ fareSats: '20' })])
    queue.collect(KEY, held({ fareSats: '10' }))
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(collect).not.toHaveBeenCalled()
  })

  it('journals its reservations apart from Taxi payments, whose older readers reject them', async () => {
    const profile = browser()
    tab(profile, vi.fn().mockRejectedValue(sent())).update(TAXI, [held()])
    await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
    expect(await readTaxiInputReservations(profile.wallet, 'regtest', SERVER)).toEqual([])
  })

  it.each([
    ['the client refused the graph', refused('COLLECT_REFUSED')],
    ['the Taxi refused to prepare it', refused('custody_release_awaiting_liquidity')],
  ])('frees the coin at once when %s before any CollectSent, then retries on the backoff only', async (_, error) => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await freed(profile)

    for (let i = 0; i < 3; i++) queue.update(TAXI, [held({ updatedAt: 2 + i })])
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS / 2)
    expect(calls(collect)).toBe(1)
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
  })

  it('keeps the coin after CollectSent and collects again with it while the entry is held and collectable', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(0)
    await kept(profile, A)

    queue.update(TAXI, [held({ updatedAt: 2 })])
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    expect(coinOf(collect, 1)).toBe(A)
  })

  it('frees nothing on a prepare error once an attempt ended in CollectSent', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent()).mockRejectedValue(refused('custody_release_in_progress'))
    tab(profile, collect).update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    await vi.advanceTimersByTimeAsync(0)
    await kept(profile, A)
  })

  it('switches to another coin once the Taxi refuses the one it retried, and never picks that one again', async () => {
    const profile = browser()
    const collect = vi
      .fn()
      .mockRejectedValueOnce(sent())
      .mockRejectedValueOnce(refused('custody_owner_coin_invalid'))
      .mockRejectedValue(sent())
    tab(profile, collect).update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    expect(coinOf(collect, 1)).toBe(A)

    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS * 2)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(3))
    expect(coinOf(collect, 2)).toBe(B)
    await vi.advanceTimersByTimeAsync(0)
    await kept(profile, B)
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS * 4)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(4))
    expect(coinOf(collect, 3)).toBe(B)
  })

  it.each([
    ['the next coin', 'operator key tweaks, which a Taxi from before 1476025c leaves off', [new Uint8Array(32)], B],
    ['the same coin', 'no operator key tweaks', undefined, A],
  ])('tries %s after the client refuses the release of a coin with %s', async (_, __, operatorKeyTweaks, next) => {
    const profile = browser()
    const first = { ...A, operatorKeyTweaks } as ExtendedVirtualCoin
    const getCoins = async () => [first, B].filter((c) => !profile.isHeld(c))
    const collect = vi.fn().mockRejectedValueOnce(refused('COLLECT_REFUSED')).mockResolvedValue(RELEASE)
    tab(profile, collect, { getCoins }).update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    expect(coinOf(collect, 0)).toBe(first)
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    expect(keyOf(coinOf(collect, 1))).toBe(keyOf(next))
  })

  it('frees a kept coin that is spent elsewhere and waits a retry before picking another', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE)
    tab(profile, collect).update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    profile.spent.add(keyOf(A))

    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await freed(profile)
    expect(calls(collect)).toBe(1)
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    expect(coinOf(collect, 1)).toBe(B)
  })

  it('keeps the coin while a release is in flight and frees it once its txid appears', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent())
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())

    queue.update(TAXI, [held({ state: 'releasing', collectable: false, updatedAt: 2 })])
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2)
    await kept(profile, A)
    queue.update(TAXI, [held({ state: 'released', collectable: false, releaseTxid: RELEASE, updatedAt: 3 })])
    await freed(profile)
    expect(calls(collect)).toBe(1)
  })

  it.each([
    ['forfeit', held({ state: 'forfeit', collectable: false, updatedAt: 2 })],
    ['held but not collectable', held({ collectable: false, updatedAt: 2 })],
  ])('frees a coin CollectSent kept once the entry is %s', async (_, next) => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent())
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())

    queue.update(TAXI, [next])
    await freed(profile)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(calls(collect)).toBe(1)
  })

  it.each([
    ['names no release', () => Promise.reject(sent()), held({ state: 'releasing', collectable: false, updatedAt: 2 })],
    ['took the collect but still lists it held', async () => RELEASE, held({ updatedAt: 2 })],
  ])('frees a kept coin once its Taxi %s for a while, and collects nothing more', async (_, attempt, next) => {
    const profile = browser()
    const collect = vi.fn(attempt)
    const queue = tab(profile, collect, { collected: () => false, onCollected: undefined })
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())

    queue.update(TAXI, [next])
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2)
    expect(profile.holds.get(ID)).toEqual([keyOf(A)])
    queue.update(TAXI, [{ ...next, updatedAt: 3 }])
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2)
    await freed(profile)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(calls(collect)).toBe(1)
  })

  it.each([
    ['forfeit', held({ state: 'forfeit', collectable: false, updatedAt: 2 })],
    ['released under a txid no record holds', held({ state: 'released', releaseTxid: RELEASE, updatedAt: 2 })],
  ])('cools a Taxi that lists an entry it took a signature for as %s with the coin unspent', async (_, next) => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())

    queue.update(TAXI, [next, held({ transferId: 't2' })])
    await freed(profile)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(calls(collect)).toBe(1)
  })

  it('frees without cooling its Taxi a coin the release spent, though no record names that release', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE)
    const queue = tab(profile, collect, { collected: () => false })
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())

    profile.spent.add(keyOf(A))
    queue.update(TAXI, [held({ state: 'released', releaseTxid: RELEASE, updatedAt: 2 }), held({ transferId: 't2' })])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    expect(coinOf(collect, 1)).toBe(B)
  })

  it('frees a coin it no longer needs while the coin read fails', async () => {
    const profile = browser()
    let down = false
    const getCoins = async () => {
      if (down) throw new Error('indexer: down')
      return [A, B].filter((c) => !profile.isHeld(c) && !profile.spent.has(keyOf(c)))
    }
    const collect = vi.fn().mockRejectedValueOnce(sent())
    const queue = tab(profile, collect, { getCoins })
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(0)

    down = true
    queue.update(TAXI, [held({ state: 'forfeit', collectable: false, updatedAt: 2 }), held({ transferId: 't2' })])
    await freed(profile)
  })

  it('frees the coin at the attempt cap and waits long before trying again', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValue(sent())
    tab(profile, collect).update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await kept(profile, A)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(COLLECT_ATTEMPTS))
    await freed(profile)

    await vi.advanceTimersByTimeAsync(COLLECT_CAP_BACKOFF_MS - COLLECT_MAX_RETRY_MS)
    expect(calls(collect)).toBe(COLLECT_ATTEMPTS)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    await vi.waitFor(() => expect(calls(collect)).toBeGreaterThan(COLLECT_ATTEMPTS))
  })

  it('treats a reservation left mid-call as CollectSent after a reload', async () => {
    const profile = browser()
    const hung = vi.fn(() => new Promise<string>(() => {}))
    const before = tab(profile, hung)
    before.update(TAXI, [held()])
    await vi.waitFor(() => expect(hung).toHaveBeenCalledOnce())
    before.dispose()

    const collect = vi.fn().mockRejectedValue(refused('custody_release_in_progress'))
    tab(profile, collect).update(TAXI, [held()])
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS / 2)
    expect(collect).not.toHaveBeenCalled()
    await kept(profile, A)
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    expect(coinOf(collect, 0)).toBe(A)
    await vi.advanceTimersByTimeAsync(0)
    await kept(profile, A)
  })

  it('retries a resume soon while the wallet cannot read the coin it kept, and charges its Taxi no attempt', async () => {
    const profile = browser()
    const before = tab(profile, vi.fn().mockRejectedValue(sent()))
    before.update(TAXI, [held()])
    await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(0)
    before.dispose()

    const findCoin = vi.fn(async () => A)
    for (let i = 0; i < COLLECT_ATTEMPTS; i++) findCoin.mockRejectedValueOnce(new Error('worker: timed out'))
    const collect = vi.fn(async () => RELEASE)
    tab(profile, collect, { findCoin }).update(TAXI, [held()])
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS * (COLLECT_ATTEMPTS + 2))
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    expect(coinOf(collect, 0)).toBe(A)
    expect(localStorage.getItem('taxiCollectCooling')).toBeNull()
  })

  it('carries a tapped collect on after a reload while the fare is the one accepted', async () => {
    const profile = browser()
    const before = tab(profile, vi.fn().mockRejectedValue(sent()))
    before.update(TAXI, [held({ fareSats: '10' })])
    before.collect(KEY, held({ fareSats: '10' }))
    await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(0)
    before.dispose()

    const collect = vi.fn(async () => RELEASE)
    tab(profile, collect).update(TAXI, [held({ fareSats: '10' })])
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    expect(coinOf(collect, 0)).toBe(A)
  })

  it('collects nothing when the entry moves on while its coin is being reserved', async () => {
    const profile = browser()
    const reservations = collectReservations(profile.wallet, 'regtest', SERVER)
    let resume!: () => void
    const gate = new Promise<void>((resolve) => (resume = resolve))
    const collect = vi.fn(async () => RELEASE)
    const queue = tab(profile, collect, {
      reservations: {
        ...reservations,
        reserve: async (...args) => {
          const hold = await reservations.reserve(...args)
          await gate
          return hold
        },
      },
    })
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(profile.holds.size).toBe(1))

    queue.update(TAXI, [held({ state: 'forfeit', collectable: false, updatedAt: 2 })])
    resume()
    await freed(profile)
    expect(collect).not.toHaveBeenCalled()
  })

  it('keeps a collected coin the indexer has not seen spent until the Taxi reports the release', async () => {
    const profile = browser()
    const collect = vi.fn(async () => RELEASE)
    const queue = tab(profile, collect, { collected: () => false, onCollected: undefined })
    queue.update(TAXI, [held()])
    await vi.waitFor(async () => expect(await journal(profile)).toMatchObject([{ phase: 'submitted' }]))
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS / 2)
    expect(profile.holds.get(ID)).toEqual([keyOf(A)])

    queue.update(TAXI, [held({ state: 'released', collectable: false, releaseTxid: RELEASE, updatedAt: 2 })])
    await freed(profile)
    expect(calls(collect)).toBe(1)
  })

  it('runs one collect at a time across tabs', async () => {
    const profile = browser()
    const lock = mutex()
    let finish!: (txid: string) => void
    const first = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = (txid) => {
            profile.spent.add(keyOf(A))
            resolve(txid)
          }
        }),
    )
    const second = vi.fn(async () => RELEASE)
    tab(profile, first, { coordinate: lock }).update(TAXI, [held()])
    await vi.waitFor(() => expect(first).toHaveBeenCalledOnce())
    tab(profile, second, { coordinate: lock }).update(TAXI, [held()])
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(second).not.toHaveBeenCalled()

    finish(RELEASE)
    await freed(profile)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(second).not.toHaveBeenCalled()
  })

  it('stops collecting an entry automatically once it is no longer free, freeing the coin CollectSent kept', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())

    queue.update(TAXI, [held({ fareSats: '5', updatedAt: 2 })])
    await freed(profile)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(calls(collect)).toBe(1)
    queue.collect(KEY, held({ fareSats: '5', updatedAt: 2 }))
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
  })

  it('retries a tapped fare automatically only while it is the fare the tap accepted', async () => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValue(sent())
    const queue = tab(profile, collect)
    queue.update(TAXI, [held({ fareSats: '10' })])
    queue.collect(KEY, held({ fareSats: '10' }))
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    queue.update(TAXI, [held({ fareSats: '10', updatedAt: 2 })])
    await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))

    queue.update(TAXI, [held({ fareSats: '20', updatedAt: 3 })])
    await freed(profile)
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(calls(collect)).toBe(2)
  })

  it('shows an entry no coin can carry out and collects nothing', async () => {
    const profile = browser()
    const collect = vi.fn(async () => RELEASE)
    const queue = tab(profile, collect)
    queue.update(TAXI, [held({ neededSats: '5000' })])
    await vi.waitFor(() => expect(queue.snapshot().held.get(KEY)).toMatchObject({ coin: false }))
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(collect).not.toHaveBeenCalled()
    expect(profile.holds.size).toBe(0)
  })

  it('collects nothing while the wallet is locked', async () => {
    const profile = browser()
    let unlocked = false
    const collect = vi.fn(async () => RELEASE)
    const queue = tab(profile, collect, { allowed: () => unlocked })
    queue.update(TAXI, [held()])
    await vi.advanceTimersByTimeAsync(COLLECT_MAX_RETRY_MS)
    expect(collect).not.toHaveBeenCalled()

    unlocked = true
    queue.wake()
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
  })

  it.each([
    ['held', (updatedAt: number) => held({ updatedAt })],
    ['releasing', (updatedAt: number) => held({ state: 'releasing', collectable: false, updatedAt })],
  ])('frees a kept coin on time however often its Taxi lists the entry %s for an instant', async (_, listed) => {
    const profile = browser()
    const collect = vi.fn().mockRejectedValueOnce(sent())
    const queue = tab(profile, collect)
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(0)
    queue.update(TAXI, [])
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.3)
      queue.update(TAXI, [listed(2 + i)])
      queue.update(TAXI, [])
    }
    await kept(profile, A)
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.2)
    await freed(profile)
    expect(calls(collect)).toBe(1)
  })

  it('frees a kept coin on time when its Taxi turns the entry back to held only while a retry starts', async () => {
    const profile = browser()
    let open: (() => void) | undefined
    const findCoin = async (outpoint: { txid: string; vout: number }) => {
      await new Promise<void>((resolve) => (open = resolve))
      return [A, B].find((c) => keyOf(c) === keyOf(outpoint))
    }
    const releasing = (updatedAt: number) => held({ state: 'releasing', collectable: false, updatedAt })
    const collect = vi.fn().mockRejectedValueOnce(sent())
    const queue = tab(profile, collect, { findCoin })
    queue.update(TAXI, [held()])
    await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
    for (let i = 0; i < 3; i++) {
      queue.update(TAXI, [releasing(2 + 2 * i)])
      await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.3)
      queue.update(TAXI, [held({ updatedAt: 3 + 2 * i })])
      await vi.waitFor(() => expect(open).toBeDefined())
      queue.update(TAXI, [releasing(4 + 2 * i)])
      open!()
      open = undefined
    }
    await kept(profile, A)
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.2)
    await freed(profile)
    expect(calls(collect)).toBe(1)
  })

  it('frees a kept coin on time across a reload once its Taxi goes quiet', async () => {
    const profile = browser()
    const first = tab(profile, vi.fn().mockRejectedValue(sent()))
    first.update(TAXI, [held()])
    await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(0)
    first.update(TAXI, [])
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.6)
    first.dispose()

    const reloaded = tab(profile, vi.fn())
    reloaded.wake()
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.3)
    await kept(profile, A)
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS * 0.2)
    await freed(profile)
  })

  it('lets no entry of a Taxi whose kept coin ran out take a coin for long, across a reload, until a tap', async () => {
    const profile = browser()
    const first = tab(profile, vi.fn().mockRejectedValue(sent()))
    first.update(TAXI, [held()])
    await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(0)
    first.update(TAXI, [held({ state: 'releasing', collectable: false, updatedAt: 2 })])
    await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS)
    await freed(profile)
    first.dispose()

    const collect = vi.fn(async () => RELEASE)
    const reloaded = tab(profile, collect)
    const free = held({ updatedAt: 3 })
    const charging = held({ transferId: 't2', fareSats: '10' })
    reloaded.update(TAXI, [free, charging])
    await vi.advanceTimersByTimeAsync(COLLECT_CAP_BACKOFF_MS * 0.9)
    expect(collect).not.toHaveBeenCalled()
    reloaded.collect(`${TAXI} t2`, charging)
    await vi.waitFor(() => expect(collect).toHaveBeenCalledTimes(2))
    expect(collect).toHaveBeenCalledWith(TAXI, free, expect.anything(), expect.anything())
    expect(collect).toHaveBeenCalledWith(TAXI, charging, expect.anything(), expect.anything())
  })

  describe('past the bound', () => {
    const releasing = () => held({ state: 'releasing', collectable: false, updatedAt: 2 })
    const paid = () => held({ state: 'released', collectable: false, releaseTxid: RELEASE, updatedAt: 3 })
    const other = held({ transferId: 't2' })
    const cooled = () =>
      (JSON.parse(localStorage.getItem('taxiCollectCooling') ?? '{}') as Record<string, number>)[TAXI]
    const keep = async (profile: ReturnType<typeof browser>, collect = vi.fn().mockRejectedValueOnce(sent())) => {
      const queue = tab(profile, collect)
      queue.update(TAXI, [held()])
      await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(0)
      return queue
    }
    const late = () => vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS + COLLECT_RETRY_MS)
    // As takeHeld does, the release a listing names is recorded before the queue hears it.
    const listPaid = (profile: ReturnType<typeof browser>, queue: HeldCollectQueue) => {
      profile.released.add(KEY)
      queue.update(TAXI, [paid(), other])
    }

    it.each([
      [
        'hears the listing before it checks',
        async (profile: ReturnType<typeof browser>) => {
          ;(await keep(profile)).dispose()
          await late()
          const collect = vi.fn(async () => RELEASE)
          listPaid(profile, tab(profile, collect))
          return collect
        },
      ],
      [
        'checks before the listing',
        async (profile: ReturnType<typeof browser>) => {
          ;(await keep(profile)).dispose()
          await late()
          const collect = vi.fn(async () => RELEASE)
          const reopened = tab(profile, collect)
          reopened.wake()
          await vi.advanceTimersByTimeAsync(0)
          listPaid(profile, reopened)
          return collect
        },
      ],
      [
        'unlocks on the entries from before the lock',
        async (profile: ReturnType<typeof browser>) => {
          const collect = vi.fn().mockRejectedValueOnce(sent()).mockResolvedValue(RELEASE)
          const queue = await keep(profile, collect)
          queue.update(TAXI, [releasing()])
          queue.setActive(false)
          await late()
          queue.setActive(true)
          await vi.advanceTimersByTimeAsync(0)
          listPaid(profile, queue)
          return collect
        },
      ],
      [
        'hears the listing while it frees the coin',
        async (profile: ReturnType<typeof browser>) => {
          ;(await keep(profile)).dispose()
          await late()
          const base = collectReservations(profile.wallet, 'regtest', SERVER)
          let open: (() => void) | undefined
          const free = vi.fn(async (id: string) => {
            await new Promise<void>((resolve) => (open = resolve))
            return base.free(id)
          })
          const collect = vi.fn(async () => RELEASE)
          const reopened = tab(profile, collect, { reservations: { ...base, free } })
          reopened.wake()
          await vi.waitFor(() => expect(free).toHaveBeenCalledOnce())
          listPaid(profile, reopened)
          open!()
          return collect
        },
      ],
    ])('lets a Taxi that named its release keep collecting when a page %s', async (_, comeBack) => {
      const profile = browser()
      const collect = await comeBack(profile)
      await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
      expect(collect).toHaveBeenCalledWith(TAXI, other, expect.anything(), expect.anything())
      expect(cooled() ?? 0).toBe(0)
    })

    it('frees without cooling its Taxi a coin another tab collected with while this one waited', async () => {
      const profile = browser()
      const lock = mutex()
      let settle: ((txid: string) => void) | undefined
      const first = vi.fn(() => new Promise<string>((resolve) => (settle = resolve)))
      tab(profile, first, { coordinate: lock }).update(TAXI, [held()])
      await vi.waitFor(() => expect(first).toHaveBeenCalledOnce())
      const second = vi.fn(async () => RELEASE)
      tab(profile, second, { coordinate: lock }).update(TAXI, [held()])
      await late()
      settle!(RELEASE)
      await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
      await freed(profile)
      expect(second).not.toHaveBeenCalled()
      expect(cooled() ?? 0).toBe(0)
    })

    it('keeps a Taxi cooled that names, after its kept coin ran out, a release no record holds', async () => {
      const profile = browser()
      ;(await keep(profile)).dispose()
      await late()
      const collect = vi.fn(async () => RELEASE)
      const reopened = tab(profile, collect)
      reopened.wake()
      await vi.advanceTimersByTimeAsync(0)
      reopened.update(TAXI, [paid(), other])
      await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
      expect(collect).not.toHaveBeenCalled()
      expect(cooled()).toBeGreaterThan(Date.now())
    })

    it('frees without cooling its Taxi a collected coin a reload finds unlisted, once its release is recorded', async () => {
      const profile = browser()
      const before = tab(
        profile,
        vi.fn(async () => RELEASE),
        { collected: () => false },
      )
      before.update(TAXI, [held()])
      await vi.waitFor(async () => expect(await journal(profile)).toMatchObject([{ phase: 'submitted' }]))
      before.dispose()

      tab(profile, vi.fn()).wake()
      await freed(profile)
      expect(cooled() ?? 0).toBe(0)
    })

    it('frees a kept coin whose release was recorded though its Taxi no longer lists the entry', async () => {
      const profile = browser()
      const queue = await keep(profile)
      profile.released.add(KEY)
      queue.update(TAXI, [paid()])
      queue.update(TAXI, [])
      await vi.advanceTimersByTimeAsync(COLLECT_RETRY_MS)
      await freed(profile)
      expect(cooled() ?? 0).toBe(0)
    })

    it.each([
      [
        'the free',
        (profile: ReturnType<typeof browser>) => {
          const base = collectReservations(profile.wallet, 'regtest', SERVER)
          let failed = false
          const free = async (id: string) => {
            if (!failed && Date.now() >= COLLECT_ORPHAN_MS) {
              failed = true
              throw new Error('service worker: timeout')
            }
            return base.free(id)
          }
          return { reservations: { ...base, free } }
        },
      ],
      [
        'the lock',
        () => {
          const lock = mutex()
          let failed = false
          const coordinate = (run: () => Promise<void>) => {
            if (failed || Date.now() < COLLECT_ORPHAN_MS) return lock(run)
            failed = true
            return Promise.reject(new Error('identity: service worker gone'))
          }
          return { coordinate }
        },
      ],
    ])('frees a kept coin soon after the bound when %s fails once there', async (_, failing) => {
      const profile = browser()
      vi.setSystemTime(0)
      const queue = tab(profile, vi.fn().mockRejectedValue(sent()), failing(profile))
      queue.update(TAXI, [held()])
      await vi.waitFor(async () => expect(await journal(profile)).toHaveLength(1))
      await vi.advanceTimersByTimeAsync(0)
      queue.update(TAXI, [releasing()])
      await vi.advanceTimersByTimeAsync(COLLECT_ORPHAN_MS + COLLECT_RETRY_MS * 2)
      await freed(profile)
    })

    it('trusts no stamp from a clock that ran ahead', async () => {
      const profile = browser()
      ;(await keep(profile, vi.fn().mockRejectedValue(sent()))).dispose()
      localStorage.setItem('taxiCollectKept', JSON.stringify({ [KEY]: Date.now() + 86_400_000 }))
      tab(profile, vi.fn()).update(TAXI, [releasing()])
      await late()
      await freed(profile)
    })

    it('trusts no cool-off longer than one, and checks again no sooner for it', async () => {
      const profile = browser()
      localStorage.setItem('taxiCollectCooling', JSON.stringify({ [TAXI]: Date.now() + 30 * 86_400_000 }))
      const base = collectReservations(profile.wallet, 'regtest', SERVER)
      const list = vi.fn(base.list)
      const collect = vi.fn(async () => {
        profile.spent.add(keyOf(A))
        return RELEASE
      })
      const queue = tab(profile, collect, { reservations: { ...base, list } })
      queue.update(TAXI, [held()])
      await vi.waitFor(() => expect(collect).toHaveBeenCalledOnce())
      await freed(profile)
      const checks = calls(list)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(calls(list) - checks).toBeLessThan(3)
      queue.dispose()
    })
  })
})
