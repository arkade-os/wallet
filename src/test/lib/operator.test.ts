import { beforeEach, describe, it, expect, vi } from 'vitest'

const { captureException } = vi.hoisted(() => ({ captureException: vi.fn() }))
vi.mock('@sentry/react', () => ({ captureException }))

// Keep the real SDK (so ArkError stays a real class for the instanceof check in
// getOperatorInfo) and only override RestOperatorProvider to control what getInfo throws.
vi.mock('@arkade-os/sdk', async (importOriginal) => {
  const actual = (await importOriginal()) as any
  return {
    ...actual,
    RestOperatorProvider: class {
      constructor(public url: string) {}
      async getInfo() {
        // arkd's real guard error reaches us WITHOUT metadata (empty details[]),
        // with the min only in the message — exercise that path explicitly.
        if (this.url.includes('nometa')) {
          throw new actual.ArkError(48, 'server requires build version header >= 0.9.10', 'BUILD_VERSION_TOO_OLD')
        }
        if (this.url.includes('too-old')) {
          throw new actual.ArkError(3, 'server requires build version header >= 0.9.10', 'BUILD_VERSION_TOO_OLD', {
            min_version: '0.9.10',
          })
        }
        if (this.url.includes('down')) throw new actual.ProviderUnavailableError('network down')
        throw new Error('Invalid operator response')
      }
    },
  }
})

import { ArkNote, FetchError, ProviderUnavailableError } from '@arkade-os/sdk'
import {
  EXECUTOR_SETTLE_TIMEOUT_MS,
  getOperatorInfo,
  getDisplayAddresses,
  getReceivingAddresses,
  canOpenWithCachedOperator,
  operatorErrorText,
  emptyOperatorInfo,
  byExpiryAsc,
  collaborativeExitWithFees,
  getTxHistory,
  getUnrolledVtxos,
  InsufficientFundsError,
  maxCollaborativeExit,
  planCollaborativeExit,
  redeemNotes,
  settleVtxos,
} from '../../lib/operator'
import { saveTransactionActivityMetadata } from '../../lib/storage'
import { walletFingerprint } from '../../lib/sentry'
import fixtures from '../fixtures.json'

beforeEach(() => {
  localStorage.clear()
  captureException.mockClear()
})

const HOUR = 3_600_000
const DAY = 24 * HOUR
// mutinynet's offchain input program as of 2026-10-24.
const youngCoinFee = { offchainInput: "inputType == 'vtxo' && now() - birth < 86400.0 ? amount * 0.002 : 0.0" }
const DUST = 330

const aged = (txid: string, value: number, ageMs: number) => ({
  txid,
  vout: 0,
  value,
  isSwept: false,
  createdAt: new Date(Date.now() - ageMs),
  expiresAt: new Date(Date.now() + 29 * DAY),
})

const feeWallet = (settle: ReturnType<typeof vi.fn>) => ({
  settle,
  getAddress: async () => fixtures.lib.address.ark[0].address,
  getBoardingAddress: async () => fixtures.lib.address.btc[0],
})

const declaredFee = ({ inputs, outputs }: { inputs: { value: number }[]; outputs: { amount: bigint }[] }) =>
  inputs.reduce((sum, input) => sum + input.value, 0) - outputs.reduce((sum, output) => sum + Number(output.amount), 0)

describe('byExpiryAsc', () => {
  it('sorts known expiries ascending and places missing expiry last', () => {
    const items = [
      { id: 'no-expiry', expiresAt: undefined },
      { id: 'later', expiresAt: new Date(2000) },
      { id: 'null-expiry', expiresAt: null },
      { id: 'earlier', expiresAt: new Date(1000) },
    ]

    const sorted = [...items].sort(byExpiryAsc).map((i) => i.id)

    expect(sorted).toEqual(['earlier', 'later', 'no-expiry', 'null-expiry'])
  })
})

describe('operatorErrorText', () => {
  it('returns the update-required message when outdated', () => {
    expect(operatorErrorText({ ...emptyOperatorInfo, outdated: true, minBuildVersion: '0.9.10' }, 'x')).toBe(
      'Your wallet is outdated and needs to be updated to be compatible with the latest Arkade version.',
    )
  })
})

describe('getOperatorInfo', () => {
  it('uses the initialized wallet provider for the current operator', async () => {
    const getInfo = vi.fn().mockResolvedValue({
      ...emptyOperatorInfo,
      network: 'regtest',
      signerPubkey: '11'.repeat(32),
    })

    const info = await getOperatorInfo('wallet.example.com', { getOperatorInfo: getInfo })

    expect(getInfo).toHaveBeenCalledWith({ requireLive: true })
    expect(info.unreachable).toBe(false)
    expect(info.url).toBe('wallet.example.com')
  })

  it('preserves retryability through the service-worker wallet error wrapper', async () => {
    const source = {
      getOperatorInfo: vi.fn().mockRejectedValue(
        new Error('Failed to get operator info: network down', {
          cause: new ProviderUnavailableError('network down'),
        }),
      ),
    }

    const info = await getOperatorInfo('wallet.example.com', source)

    expect(info.retryable).toBe(true)
  })

  it('preserves retryability when a FetchError wraps a terminal cause', async () => {
    const source = {
      getOperatorInfo: vi
        .fn()
        .mockRejectedValue(new FetchError('network request failed', { cause: new Error('terminal cause') })),
    }

    const info = await getOperatorInfo('wallet.example.com', source)

    expect(info.retryable).toBe(true)
  })

  it('flags outdated (not just unreachable) on BUILD_VERSION_TOO_OLD', async () => {
    const info = await getOperatorInfo('too-old.example.com')
    expect(info.unreachable).toBe(true)
    expect(info.outdated).toBe(true)
    expect(info.retryable).toBeFalsy()
    expect(info.minBuildVersion).toBe('0.9.10')
  })

  it('extracts the min version from the message when metadata is absent', async () => {
    const info = await getOperatorInfo('nometa.example.com')
    expect(info.outdated).toBe(true)
    expect(info.minBuildVersion).toBe('0.9.10')
  })

  it('allows a cached boot on a retryable provider failure', async () => {
    const info = await getOperatorInfo('down.example.com')
    expect(info.unreachable).toBe(true)
    expect(info.retryable).toBe(true)
    expect(info.outdated).toBeFalsy()
  })

  it('keeps an invalid operator response terminal', async () => {
    const info = await getOperatorInfo('invalid.example.com')
    expect(info.unreachable).toBe(true)
    expect(info.retryable).toBe(false)
  })
})

it('allows legacy local wallets but rejects cached startup for a different operator or network', () => {
  const wallet = { nextRollover: 0, pubkey: 'stored-wallet', network: 'regtest' as const }
  const outage = {
    ...emptyOperatorInfo,
    unreachable: true,
    retryable: true,
    network: 'regtest',
    url: 'https://operator',
  }

  expect(canOpenWithCachedOperator(wallet, outage)).toBe(true)
  expect(canOpenWithCachedOperator({ ...wallet, operatorUrl: 'https://another-operator' }, outage)).toBe(false)
  expect(canOpenWithCachedOperator(wallet, { ...outage, network: 'bitcoin' })).toBe(false)
})

describe('settle failure reporting', () => {
  const identityKey = new Uint8Array(32).fill(5)
  const failingWallet = {
    getAddress: async () => fixtures.lib.address.ark[0].address,
    identity: { xOnlyPublicKey: async () => identityKey },
    getBoardingAddress: async () => fixtures.lib.address.btc[0],
    settle: async () => {
      throw new Error('settle failed')
    },
  }

  it('reports input count, total and a wallet fingerprint only', async () => {
    const note = new ArkNote(new Uint8Array(32).fill(7), 1000).toString()

    await expect(redeemNotes(failingWallet as any, [note])).rejects.toThrow('settle failed')

    const [, options] = captureException.mock.calls[0]
    const { settle } = options.contexts

    expect(settle).toEqual({
      count: 1,
      totalValue: 1000,
      wallet: walletFingerprint(identityKey),
    })
    expect(JSON.stringify(settle)).not.toMatch(/[0-9a-f]{20,}/i)
  })
})

describe('collaborativeExitWithFees', () => {
  const exit = async (
    wallet: unknown,
    inputAmount: number,
    outputAmount: number,
    intentFee: Record<string, string>,
    destination = fixtures.lib.address.btc[0],
  ) =>
    collaborativeExitWithFees(
      wallet as any,
      await planCollaborativeExit(wallet as any, inputAmount, intentFee, DUST),
      outputAmount,
      destination,
    )

  it('selects only coins generic spending may use, as the SDK settle path does', async () => {
    const escrowed = { txid: 'escrowed', vout: 0, value: 5_000, expiresAt: new Date(1_000) }
    const plain = { txid: 'plain', vout: 0, value: 5_000, expiresAt: new Date(2_000) }
    const getSpendableVtxos = vi.fn().mockResolvedValue([plain])
    const settle = vi.fn().mockResolvedValue('commitment-txid')
    const wallet = {
      getVtxos: async () => [escrowed, plain],
      getSpendableVtxos,
      settle,
      getAddress: async () => fixtures.lib.address.ark[0].address,
      getBoardingAddress: async () => fixtures.lib.address.btc[0],
    }

    await exit(wallet, 3_000, 2_900, {})

    expect(getSpendableVtxos).toHaveBeenCalledWith({ withRecoverable: true, genericallySpendableOnly: true })
    expect(settle.mock.calls[0][0].inputs.map((vtxo: { txid: string }) => vtxo.txid)).toEqual(['plain'])
  })

  it('fails closed when an older worker refuses the scope, without falling back to the raw read', async () => {
    const getVtxos = vi.fn().mockResolvedValue([{ txid: 'escrowed', vout: 0, value: 5_000 }])
    const settle = vi.fn()
    const refused = new Error('Service worker does not support the requested contract scope or freshness check')
    const wallet = { getVtxos, getSpendableVtxos: vi.fn().mockRejectedValue(refused), settle }

    await expect(exit(wallet, 3_000, 2_900, {})).rejects.toBe(refused)
    expect(getVtxos).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
  })

  it('pays the intent fee arkd charges a young coin', async () => {
    const settle = vi.fn().mockResolvedValue('commitment-txid')
    const wallet = { ...feeWallet(settle), getSpendableVtxos: async () => [aged('young', 63_000, HOUR)] }
    const destination = fixtures.lib.address.btc[0]

    await exit(wallet, 61_765, 61_765, youngCoinFee, destination)

    const params = settle.mock.calls[0][0]
    expect(declaredFee(params)).toBe(126)
    expect(params.outputs.find((o: { address: string }) => o.address === destination).amount).toBe(BigInt(61_765))
  })

  it('charges a coin past the young window nothing', async () => {
    const settle = vi.fn().mockResolvedValue('commitment-txid')
    const wallet = { ...feeWallet(settle), getSpendableVtxos: async () => [aged('old', 63_000, 2 * DAY)] }

    await exit(wallet, 61_765, 61_765, youngCoinFee)

    expect(declaredFee(settle.mock.calls[0][0])).toBe(0)
  })

  it('makes the change pay its own output fee on top of the inputs', async () => {
    const wallet = { ...feeWallet(vi.fn()), getSpendableVtxos: async () => [aged('young', 63_000, HOUR)] }

    const plan = await planCollaborativeExit(wallet as any, 50_000, { ...youngCoinFee, offchainOutput: '200.0' }, DUST)

    expect(plan.fee).toBe(126 + 200)
    expect(plan.change?.amount).toBe(BigInt(63_000 - 126 - 50_000 - 200))
  })

  it('prices the change at the amount it is emitted with, not before its fee', async () => {
    const wallet = { ...feeWallet(vi.fn()), getSpendableVtxos: async () => [aged('old', 60_050, 2 * DAY)] }

    // 10_050 left pays 100, but the 9_950 that would remain costs 200.
    const plan = await planCollaborativeExit(
      wallet as any,
      50_000,
      { offchainOutput: 'amount < 10000.0 ? 200.0 : 100.0' },
      DUST,
    )

    expect(plan.change?.amount).toBe(BigInt(9_850))
    expect(plan.fee).toBe(200)
  })

  it('spends a coin that owes no intent fee before one that expires sooner', async () => {
    const settle = vi.fn().mockResolvedValue('commitment-txid')
    const young = { ...aged('young', 63_000, HOUR), expiresAt: new Date(Date.now() + 5 * DAY) }
    const wallet = { ...feeWallet(settle), getSpendableVtxos: async () => [aged('old', 63_000, 2 * DAY), young] }

    await exit(wallet, 61_765, 61_765, youngCoinFee)

    expect(settle.mock.calls[0][0].inputs.map((vtxo: { txid: string }) => vtxo.txid)).toEqual(['old'])
  })

  it('adds a change below dust to the fee, since arkd refuses the output', async () => {
    const wallet = { ...feeWallet(vi.fn()), getSpendableVtxos: async () => [aged('old', 100_300, 2 * DAY)] }

    const plan = await planCollaborativeExit(wallet as any, 100_000, youngCoinFee, DUST)

    expect(plan).toEqual({ inputs: [expect.objectContaining({ txid: 'old' })], fee: 300 })
  })

  const assetCoin = {
    ...aged('assets', 330, HOUR),
    expiresAt: new Date(Date.now() + DAY),
    assets: [{ assetId: 'ab'.repeat(34), amount: BigInt(3_886) }],
  }

  it('leaves a coin with assets out when the plain coins cover the exit', async () => {
    const wallet = {
      ...feeWallet(vi.fn()),
      getSpendableVtxos: async () => [assetCoin, aged('plain', 100_000, 2 * DAY)],
    }

    const plan = await planCollaborativeExit(wallet as any, 100_000, { offchainOutput: '1.0' }, DUST)

    expect(plan).toEqual({ inputs: [expect.objectContaining({ txid: 'plain' })], fee: 0 })
  })

  it('keeps spending when coins with assets cover the exit with no change at all', async () => {
    const exact = { ...aged('exact', 50_000, 2 * DAY), assets: assetCoin.assets, expiresAt: new Date(Date.now() + DAY) }
    const carrier = { ...aged('carrier', 1_000, 2 * DAY), assets: assetCoin.assets }
    const wallet = {
      ...feeWallet(vi.fn()),
      getSpendableVtxos: async () => [carrier, exact, aged('plain', 50_000, 2 * DAY)],
    }

    const plan = await planCollaborativeExit(wallet as any, 100_000, {}, DUST)

    expect(plan.inputs.map((vtxo) => vtxo.txid)).toEqual(['plain', 'exact', 'carrier'])
    expect(plan).toMatchObject({ fee: 0, change: { amount: BigInt(1_000) } })
  })

  it('caps a send-max at what the plain coins net, which the planner then spends exactly', async () => {
    const wallet = { ...feeWallet(vi.fn()), getSpendableVtxos: async () => [aged('young', 100_000, HOUR), assetCoin] }

    const most = await maxCollaborativeExit(wallet as any, youngCoinFee, DUST)

    expect(most).toBe(99_800)
    expect(await planCollaborativeExit(wallet as any, most, youngCoinFee, DUST)).toEqual({
      inputs: [expect.objectContaining({ txid: 'young' })],
      fee: 200,
    })
  })

  it('counts the BTC on coins with assets in a send-max, keeping a change of dust for the assets', async () => {
    const richAssets = { ...aged('rich', 50_000, HOUR), assets: assetCoin.assets }
    const wallet = { ...feeWallet(vi.fn()), getSpendableVtxos: async () => [aged('young', 100_000, HOUR), richAssets] }

    const most = await maxCollaborativeExit(wallet as any, youngCoinFee, DUST)
    const plan = await planCollaborativeExit(wallet as any, most, youngCoinFee, DUST)

    expect(most).toBe(100_000 - 200 + 50_000 - 100 - DUST)
    expect(plan.inputs.map((vtxo) => vtxo.txid)).toEqual(['young', 'rich'])
    expect(plan.change?.amount).toBe(BigInt(DUST))
  })

  it('refuses rather than leave assets on a change below dust', async () => {
    const wallet = { ...feeWallet(vi.fn()), getSpendableVtxos: async () => [assetCoin, aged('young', 100_000, HOUR)] }

    await expect(planCollaborativeExit(wallet as any, 100_000, youngCoinFee, DUST)).rejects.toBeInstanceOf(
      InsufficientFundsError,
    )
  })

  it('spends another coin so the change can carry the assets', async () => {
    const moreAssets = { ...aged('more', 50_000, HOUR), assets: assetCoin.assets }
    const wallet = {
      ...feeWallet(vi.fn()),
      getSpendableVtxos: async () => [assetCoin, aged('young', 100_000, HOUR), moreAssets],
    }

    const plan = await planCollaborativeExit(wallet as any, 100_000, youngCoinFee, DUST)

    expect(plan.inputs.map((vtxo) => vtxo.txid)).toEqual(['young', 'assets', 'more'])
    expect(plan.change?.amount).toBe(BigInt(100_000 - 200 + 330 - 1 + 50_000 - 100 - 100_000))
  })
})

describe('settleVtxos', () => {
  it('renews net of the intent fee each input owes', async () => {
    const settle = vi.fn().mockResolvedValue(undefined)
    const wallet = { ...feeWallet(settle), getBoardingUtxos: async () => [] }
    const vtxoManager = { getExpiringVtxos: async () => [aged('young', 10_000, HOUR), aged('old', 5_000, 2 * DAY)] }

    await settleVtxos(wallet as any, vtxoManager as any, BigInt(330), DAY, youngCoinFee)

    expect(declaredFee(settle.mock.calls[0][0])).toBe(20)
  })
})

describe('getTxHistory', () => {
  it('reads the flat history without local metadata — the activity list grafts that', async () => {
    saveTransactionActivityMetadata('ark-txid', { destination: 'tark1destination', networkFee: 0 })
    const wallet = {
      getTransactionHistory: async () => [
        {
          amount: 0,
          assets: [{ assetId: 'asset-id', amount: BigInt(100) }],
          createdAt: Date.now(),
          key: { arkTxid: 'ark-txid', boardingTxid: '', commitmentTxid: '' },
          settled: true,
          type: 'SENT',
        },
      ],
    }

    const [tx] = await getTxHistory(wallet as any)

    expect(tx).toMatchObject({ redeemTxid: 'ark-txid', type: 'sent' })
    expect(tx.destination).toBeUndefined()
    expect(tx.networkFee).toBeUndefined()
  })
})

describe('getUnrolledVtxos', () => {
  const coin = (over: Record<string, unknown> = {}) => ({ txid: 'a', vout: 0, value: 1_000, isUnrolled: true, ...over })

  it('asks for the exited set and keeps only what came back exited', async () => {
    const getVtxos = vi.fn().mockResolvedValue([coin({ txid: 'exited' }), coin({ txid: 'live', isUnrolled: false })])

    const result = await getUnrolledVtxos({ getVtxos } as any)

    expect(getVtxos).toHaveBeenCalledWith({ withUnrolled: true })
    expect(result.map((vtxo) => vtxo.txid)).toEqual(['exited'])
  })

  it('drops the ancestors the unroll dragged onchain with the exited coin', async () => {
    // One exit, not three: unrolling broadcasts the whole chain, so every
    // earlier coin of ours in it comes back `isUnrolled` too, carrying the same
    // value. Their offchain spend is what says they are not the money leaving.
    const getVtxos = vi
      .fn()
      .mockResolvedValue([
        coin({ txid: 'ancestor', spentBy: 'middle' }),
        coin({ txid: 'middle', isSpent: true }),
        coin({ txid: 'renewed', settledBy: 'commitment' }),
        coin({ txid: 'exited' }),
      ])

    const result = await getUnrolledVtxos({ getVtxos } as any)

    expect(result.map((vtxo) => vtxo.txid)).toEqual(['exited'])
  })

  it('still returns an exit the user has already swept', async () => {
    // The sweep is onchain, and none of the three terminal-spend facts report
    // an onchain spend — so the row is permanent rather than one that vanishes
    // when the money is finally collected.
    const getVtxos = vi.fn().mockResolvedValue([coin({ txid: 'swept', isSwept: true })])

    expect(await getUnrolledVtxos({ getVtxos } as any)).toHaveLength(1)
  })

  it('fails the reload rather than passing off "we could not ask" as "nothing exited"', async () => {
    // An empty set is spent as fact downstream — no exit rows, no asset
    // subtraction — while the sats headline still nets out a bucket that came
    // from a call that did not fail. Throwing keeps the last good snapshot.
    const getVtxos = vi.fn().mockRejectedValue(new Error('worker unreachable'))

    await expect(getUnrolledVtxos({ getVtxos } as any)).rejects.toThrow('worker unreachable')
  })
})

describe('receive addresses', () => {
  // `getAddress()` answers the Executor twin once renewal is registered
  const wallet = (boarding = 'bc1-boarding') =>
    ({
      getAddress: vi.fn(async () => 'ark1twin'),
      getBoardingAddress: vi.fn(async () => boarding),
    }) as any
  const settled = () => vi.fn(async () => ({ status: 'success' as const }))

  it('keeps getAddress() in getReceivingAddresses, where change, settle and notes land', async () => {
    await expect(getReceivingAddresses(wallet())).resolves.toEqual({
      boardingAddr: 'bc1-boarding',
      offchainAddr: 'ark1twin',
    })
  })

  it('reads the addresses only after the registration settled', async () => {
    const w = wallet()
    let settle!: () => void
    const gate = new Promise<{ status: 'success' }>((r) => (settle = () => r({ status: 'success' })))
    const pending = getDisplayAddresses(w, { settled: () => gate })

    await Promise.resolve()
    expect(w.getBoardingAddress).not.toHaveBeenCalled()
    settle()
    await pending
    expect(w.getBoardingAddress).toHaveBeenCalledTimes(1)
  })

  it('returns getAddress() for display', async () => {
    const expected = { boardingAddr: 'bc1-boarding', displayOffchainAddr: 'ark1twin' }
    await expect(getDisplayAddresses(wallet(), { settled: settled() })).resolves.toEqual(expected)
    await expect(getDisplayAddresses(wallet())).resolves.toEqual(expected)
  })

  it('does not throw on a rejected registration wait', async () => {
    const settledFails = vi.fn().mockRejectedValue(new Error('boom'))
    await expect(getDisplayAddresses(wallet(), { settled: settledFails })).resolves.toMatchObject({
      displayOffchainAddr: 'ark1twin',
    })
  })

  it('stops waiting after the timeout', async () => {
    vi.useFakeTimers()
    try {
      const w = wallet()
      const pending = getDisplayAddresses(w, { settled: () => new Promise(() => {}) })
      await vi.advanceTimersByTimeAsync(EXECUTOR_SETTLE_TIMEOUT_MS - 1)
      expect(w.getBoardingAddress).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await expect(pending).resolves.toMatchObject({ displayOffchainAddr: 'ark1twin' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('still rejects when the wallet cannot answer', async () => {
    const w = {
      getAddress: vi.fn(async () => 'ark1own'),
      getBoardingAddress: vi.fn().mockRejectedValue(new Error('down')),
    }
    await expect(getDisplayAddresses(w as any, { settled: settled() })).rejects.toThrow('down')
  })
})
