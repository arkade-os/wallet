import { afterEach, beforeEach, vi } from 'vitest'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Quote, SwapClient, SwapClientConfig } from '@arkade-os/swap'
import { SignerError } from '../../../lib/signers/types'
import { ForegroundWallet } from '../../../lib/walletRuntime'
import { ArkadeWorld, Card, HOUR, invoiceFor, markets, pass, PREIMAGE, REFUND_AFTER, START, USD } from './arkadeWorld'

const mocks = vi.hoisted(() => ({ open: vi.fn(), solver: {}, configs: [] as SwapClientConfig[] }))
vi.mock('../../../lib/nativeRepositories', () => ({
  openNativeRepositories: mocks.open,
  clearNativeRepositories: async () => undefined,
}))
vi.mock('../../../lib/logs', () => ({ consoleError: vi.fn() }))
// The native wallet supplies its own on-chain provider. Use the same simulated chain as the operator.
vi.mock('../../../lib/electrum', () => ({ electrumProvider: () => world.chain }))
vi.mock('../../../lib/swapMarkets', () => ({ discoveryOptions: () => ({ snapshot: markets }) }))
vi.mock('@arkade-os/swap', async (importOriginal) => {
  const original = await importOriginal<typeof import('@arkade-os/swap')>()
  return {
    ...original,
    IndexedDbAssetSwapRepository: original.InMemoryAssetSwapRepository,
    createSwapClient: (config: SwapClientConfig) => {
      mocks.configs.push(config)
      return original.createSwapClient({ ...config, ...mocks.solver })
    },
  }
})
const { makeSwapClient } = await import('../../../lib/swapClient')
export const { assetSwapRepository } = await import('../../../lib/swapRepository')

export const OTHER_PREIMAGE = new Uint8Array(32).fill(9)
export const LATE = START + REFUND_AFTER + 3 * HOUR
export const cancelled = () => new SignerError('cancelled')
export const agree = () => undefined
/** The link while the user started no action for swaps. */
export const refuseSwaps: Card['refuse'] = (_nth, by) => (by === 'swaps' ? new SignerError('refused') : undefined)

export let world: ArkadeWorld
export let card: Card
export let wallet: ForegroundWallet
export let client: SwapClient

export const connect = (inOneGo = true) =>
  (client = makeSwapClient(wallet, 'regtest', undefined, card.identity('swaps', inOneGo)))
export const open = async (inOneGo = true) => {
  wallet = await ForegroundWallet.open({
    identity: card.identity('wallet', inOneGo),
    network: 'regtest',
    operatorUrl: 'http://localhost:7070',
    walletMode: 'static',
    settlementConfig: false,
  })
  connect(inOneGo)
}
export const close = async () => {
  await client[Symbol.asyncDispose]()
  await wallet.clear()
}
export const restart = async (inOneGo?: boolean) => {
  await close()
  await open(inOneGo)
}
/** The options that the SDK got without a signer. */
export const optionsWithoutSigner = () => {
  makeSwapClient(wallet, 'regtest')
  return mocks.configs.at(-1)!
}

export const quoteInvoice = (preimage: Uint8Array = PREIMAGE) => client.quote({ to: invoiceFor(sha256(preimage)) })
const dollars = { give: 'arkade:regtest/slip44:1', take: `arkade:regtest/asset:${USD}`, amount: 5000n } as const
export const quoteDollars = () => client.quote({ ...dollars, amountOn: 'give' })
export const payInvoice = async (preimage?: Uint8Array) => client.accept(await quoteInvoice(preimage))
export const outcomes = async () => (await client.swaps()).map(({ outcome }) => outcome).sort()
export const stored = (quote: Quote) => assetSwapRepository.getSwapRecord(quote.id)
export const balance = () => {
  const coins = world.coins.filter(({ isSpent, isSwept, script }) => {
    return !isSpent && !isSwept && script === wallet.defaultContractScript
  })
  return coins.reduce((sum, { value }) => sum + value, 0)
}
/** Sets the clock, then lets the swap client work for a while. */
export const travelTo = async (time: number) => {
  vi.setSystemTime(time * 1000)
  await client.ready
  await pass(20)
}

/** For each test a new world and a wallet with six coins of 3000 sat. */
export const useWalletWithCard = () => {
  beforeEach(async () => {
    vi.useFakeTimers({
      now: START * 1000,
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    })
    world = new ArkadeWorld()
    card = new Card()
    mocks.open.mockImplementation(async () => world.storage)
    mocks.solver = world.solver
    await open()
    for (let coins = 0; coins < 6; coins++) world.fund(wallet.defaultContractScript, 3000)
  })

  afterEach(async () => {
    await close()
    await assetSwapRepository.clear()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
}
