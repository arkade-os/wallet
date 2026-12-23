// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sha256 } from '@noble/hashes/sha2.js'
import { ArkError, RestOperatorProvider } from '@arkade-os/sdk'
import { QuoteExpired, type Outcome, type Quote, type SwapClient, type SwapClientConfig } from '@arkade-os/swap'
import { InterruptedSendError, PaymentUnknownError, runSwapWork } from '../../../lib/signers/swaps'
import { SignerError } from '../../../lib/signers/types'
import { createSendRouter, fundedResult } from '../../../lib/sendRouter'
import { ForegroundWallet } from '../../../lib/walletRuntime'
import { ArkadeWorld, Card, HOUR, invoiceFor, markets, pass, PREIMAGE, REFUND_AFTER, START, USD } from './arkadeWorld'

const mocks = vi.hoisted(() => ({ open: vi.fn(), solver: {}, configs: [] as SwapClientConfig[] }))
vi.mock('../../../lib/nativeRepositories', () => ({
  openNativeRepositories: mocks.open,
  clearNativeRepositories: async () => undefined,
}))
vi.mock('../../../lib/logs', () => ({ consoleError: vi.fn() }))
vi.mock('../../../lib/electrum', () => ({ electrumProvider: () => ({}) }))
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
const { assetSwapRepository } = await import('../../../lib/swapRepository')

const OTHER_PREIMAGE = new Uint8Array(32).fill(9)
const LATE = START + REFUND_AFTER + 3 * HOUR
const cancelled = () => new SignerError('cancelled')
const agree = () => undefined
/** The link while the user started no action for swaps. */
const refuseSwaps: Card['refuse'] = (_nth, by) => (by === 'swaps' ? new SignerError('refused') : undefined)

let world: ArkadeWorld
let card: Card
let wallet: ForegroundWallet
let client: SwapClient

const open = async (inOneGo = true) => {
  wallet = await ForegroundWallet.open({
    identity: card.identity('wallet', inOneGo),
    network: 'regtest',
    operatorUrl: 'http://localhost:7070',
    walletMode: 'static',
    settlementConfig: false,
  })
  client = makeSwapClient(wallet, 'regtest', undefined, card.identity('swaps', inOneGo))
}
const close = async () => {
  await client[Symbol.asyncDispose]()
  await wallet.clear()
}
const restart = async (inOneGo?: boolean) => {
  await close()
  await open(inOneGo)
}

const quoteInvoice = (preimage: Uint8Array = PREIMAGE) => client.quote({ to: invoiceFor(sha256(preimage)) })
const dollars = { give: 'arkade:regtest/slip44:1', take: `arkade:regtest/asset:${USD}`, amount: 5000n } as const
const quoteDollars = () => client.quote({ ...dollars, amountOn: 'give' })
const payInvoice = async (preimage?: Uint8Array) => client.accept(await quoteInvoice(preimage))
const outcomes = async () => (await client.swaps()).map(({ outcome }) => outcome).sort()
const stored = (quote: Quote) => assetSwapRepository.getSwapRecord(quote.id)
/** Sets the clock, then lets the swap client work for a while. */
const travelTo = async (time: number) => {
  vi.setSystemTime(time * 1000)
  await pass(20)
}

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

describe('a payment', () => {
  it.each([
    ['all signatures in one go', true],
    ['one signature after the other', false],
  ])('is made once after the card was cancelled or lost, with %s', async (_name, inOneGo) => {
    await restart(inOneGo)
    expect(wallet.oneShotSubmit).toBe(true)
    await payInvoice(OTHER_PREIMAGE)
    const quote = await quoteInvoice()
    for (const made of [0, 2]) {
      card.signatures = 0
      card.refuse = (nth) => (nth >= made ? cancelled() : undefined)
      await expect(client.accept(quote)).rejects.toMatchObject({ kind: 'cancelled' })
      await pass(60)
      expect(card.signatures).toBe(made)
      expect(await stored(quote)).toMatchObject({ fundingSend: 'unsent' })
    }
    expect(world.calls).toEqual(['submit'])

    card.signatures = 0
    card.refuse = agree
    const swap = await client.accept(quote)
    expect(swap.fundingTxid).toEqual(expect.any(String))
    expect(card.signatures).toBe(4)
    expect((await client.accept(quote)).fundingTxid).toBe(swap.fundingTxid)
    expect(world.calls).toEqual(['submit', 'submit'])
    world.payInvoice()
    await pass(20)
    expect(await outcomes()).toEqual(['funded', 'paid'])
  })

  it('is made once when the send screen tries again after a cancelled card', async () => {
    const [route] = await createSendRouter({ wallet, client }).options({ raw: invoiceFor(sha256(PREIMAGE)) })
    const quote = await route.quote()
    card.refuse = cancelled
    await expect(quote.send().then(fundedResult)).rejects.toMatchObject({ kind: 'cancelled' })
    card.refuse = agree
    expect(await quote.send().then(fundedResult)).toMatchObject({ txid: expect.any(String) })
    expect(world.calls).toEqual(['submit'])
  })

  it('is made once when the button is pressed twice', async () => {
    const quote = await quoteInvoice()
    const [first, second] = await Promise.all([client.accept(quote), client.accept(quote)])
    expect(first.fundingTxid).toEqual(expect.any(String))
    expect(second.fundingTxid).toBe(first.fundingTxid)
    expect(world.calls).toEqual(['submit'])
  })

  it('is made by the second press when the first one was cancelled', async () => {
    const quote = await quoteInvoice()
    let asked = 0
    card.refuse = () => (asked++ ? undefined : cancelled())
    const [first, second] = await Promise.allSettled([client.accept(quote), client.accept(quote)])
    expect(first).toMatchObject({ status: 'rejected', reason: { kind: 'cancelled' } })
    expect(second).toMatchObject({ status: 'fulfilled', value: { fundingTxid: expect.any(String) } })
    expect(world.calls).toEqual(['submit'])
  })

  it('is made once when the swap client was built again while the card was asked for', async () => {
    const quote = await quoteInvoice()
    const old = client
    card.refuse = async () => {
      client = makeSwapClient(wallet, 'regtest', undefined, card.identity('swaps'))
      await client.start()
      return cancelled()
    }
    await expect(old.accept(quote)).rejects.toMatchObject({ kind: 'cancelled' })
    card.refuse = agree
    await pass(60)
    expect(await stored(quote)).toMatchObject({ fundingSend: 'unsent' })
    expect((await client.accept(quote)).fundingTxid).toEqual(expect.any(String))
    world.payInvoice()
    await pass(20)
    expect(await outcomes()).toEqual(['paid'])
    expect(world.calls).toEqual(['submit'])
    await old[Symbol.asyncDispose]()
  })

  it.each(['lightning', 'dollars'])('is closed when it was cancelled and its quote runs out (%s)', async (kind) => {
    const quote = await (kind === 'lightning' ? quoteInvoice() : quoteDollars())
    card.refuse = cancelled
    await expect(client.accept(quote)).rejects.toMatchObject({ kind: 'cancelled' })
    card.refuse = agree
    await pass(world.quoteLife + 2)
    expect(await outcomes()).toEqual(['cancelled'])
    await expect(client.accept(quote)).rejects.toThrow(QuoteExpired)
    expect(world.calls).toEqual([])
    expect(card.signatures).toBe(0)
  })

  it('is closed after a restart, too', async () => {
    const quote = await quoteInvoice()
    card.refuse = cancelled
    await expect(client.accept(quote)).rejects.toMatchObject({ kind: 'cancelled' })
    card.refuse = agree
    await close()
    await pass(world.quoteLife + 2)
    await open()
    expect(await outcomes()).toEqual(['cancelled'])
    expect(world.calls).toEqual([])
  })

  it('is closed and not made when somebody set the clock back', async () => {
    const quote = await quoteInvoice()
    card.refuse = cancelled
    await expect(client.accept(quote)).rejects.toMatchObject({ kind: 'cancelled' })
    card.refuse = agree
    vi.setSystemTime((START - HOUR) * 1000)
    await pass(world.quoteLife + 2)
    expect(await outcomes()).toEqual(['cancelled'])
    expect(world.calls).toEqual([])
    expect(card.signatures).toBe(0)
  })

  it('is not made when the card comes after the quote ran out', async () => {
    const quote = await quoteInvoice()
    card.refuse = () => void vi.setSystemTime((quote.expiresAt + 1) * 1000)
    await expect(client.accept(quote)).rejects.toMatchObject({ name: 'SendDeadlineExceededError' })
    expect(await outcomes()).toEqual(['cancelled'])
    expect(world.calls).toEqual([])
  })

  it('is not made again and not called sent while nobody knows whether it was', async () => {
    const quote = await quoteInvoice()
    world.losesAnswer = true
    await expect(client.accept(quote)).rejects.toThrow(PaymentUnknownError)
    card.refuse = cancelled
    for (world.offline of [true, false]) {
      await expect(client.accept(quote)).rejects.toThrow(PaymentUnknownError)
      expect(await stored(quote)).toMatchObject({ fundingSend: 'claimed' })
    }
    world.finishPending()
    expect((await client.accept(quote)).fundingTxid).toEqual(expect.any(String))
    expect(world.calls).toEqual(['submit'])
  })

  it('is not called unsent when the swap client was closed while the card was asked for', async () => {
    const quote = await quoteInvoice()
    card.refuse = () => void client[Symbol.asyncDispose]()
    await expect(client.accept(quote)).rejects.toThrow(PaymentUnknownError)
    card.refuse = agree
    await restart()
    expect((await client.accept(quote)).fundingTxid).toEqual(expect.any(String))
    expect(world.calls).toEqual(['submit'])
  })

  it('is refused before anything is stored while an earlier one is not finished', async () => {
    world.losesAnswer = true
    await expect(payInvoice()).rejects.toThrow(PaymentUnknownError)
    card.refuse = () => new SignerError('refused')
    await restart()
    await pass(1)
    await wallet.deferPendingTxRecovery()
    card.refuse = agree
    await expect(payInvoice(OTHER_PREIMAGE)).rejects.toThrow(InterruptedSendError)
    await expect(client.receive({ amount: 4950n, via: 'lightning' })).rejects.toThrow(InterruptedSendError)
    expect(await client.swaps()).toHaveLength(1)
    expect(world.calls).toEqual(['submit'])
  })
})

describe('a refund that is three hours late', () => {
  it('stays open while nobody holds the card, and works later', async () => {
    card.refuse = refuseSwaps
    await payInvoice()
    await travelTo(LATE)
    await pass(60)
    expect(await outcomes()).toEqual(['needs_recovery'])
    expect(world.calls).toEqual(['submit'])
    card.refuse = agree
    await runSwapWork(client)
    expect(await outcomes()).toEqual(['refunded'])
    expect(world.calls).toEqual(['submit', 'submit'])
  })

  it('stays open while the operator cannot be reached, and works later', async () => {
    await payInvoice()
    world.offline = true
    await travelTo(LATE)
    expect(await outcomes()).toEqual(['needs_recovery'])
    world.offline = false
    await pass(20)
    expect(await outcomes()).toEqual(['refunded'])
  })

  it('stays open when the app starts without a network and never saw the payment arrive', async () => {
    world.losesAnswer = true
    await expect(payInvoice()).rejects.toThrow(PaymentUnknownError)
    await close()
    world.finishPending()
    world.offline = true
    vi.setSystemTime(LATE * 1000)
    await open()
    await pass(20)
    expect(await outcomes()).toEqual(['needs_recovery'])
    world.offline = false
    await pass(60)
    expect(await outcomes()).toEqual(['refunded'])
    expect(world.calls).toEqual(['submit', 'submit'])
  })

  it('stays open when the operator refuses it for now', async () => {
    await payInvoice()
    vi.spyOn(RestOperatorProvider.prototype, 'submitTx').mockRejectedValueOnce(
      new ArkError(0, 'something went wrong', 'INTERNAL_ERROR'),
    )
    const seen: Outcome[] = []
    client.onUpdate(({ outcome }) => seen.push(outcome))
    await travelTo(LATE)
    expect(seen).toContain('needs_recovery')
    expect(await outcomes()).toEqual(['refunded'])
  })

  it('ends as paid when the solver was faster', async () => {
    await payInvoice()
    vi.spyOn(RestOperatorProvider.prototype, 'submitTx').mockImplementationOnce(async () => {
      world.payInvoice()
      throw new ArkError(5, 'vtxo already spent', 'VTXO_ALREADY_SPENT')
    })
    const seen: Outcome[] = []
    client.onUpdate(({ outcome }) => seen.push(outcome))
    await travelTo(LATE)
    expect(seen).not.toContain('needs_recovery')
    expect(await outcomes()).toEqual(['paid'])
  })
})

describe('the waiting work', () => {
  it('gets done in one go, and a card that goes away leaves all of it open', async () => {
    await payInvoice()
    await client.accept(await quoteDollars())
    card.refuse = refuseSwaps
    await travelTo(LATE)
    const waiting = ['cancelling', 'needs_recovery']
    expect(await outcomes()).toEqual(waiting)

    card.signatures = 0
    card.refuse = (nth) => (nth ? cancelled() : undefined)
    await expect(runSwapWork(client)).rejects.toMatchObject({ kind: 'cancelled' })
    expect(await outcomes()).toEqual(waiting)
    expect(world.calls).toEqual(['submit', 'submit'])

    card.refuse = agree
    await runSwapWork(client)
    expect(await outcomes()).toEqual(['cancelled', 'refunded'])
  })

  it('does not hold up a payment that needs no signature', async () => {
    card.refuse = refuseSwaps
    await payInvoice()
    await travelTo(LATE)
    await payInvoice(OTHER_PREIMAGE)
    world.payInvoice(OTHER_PREIMAGE)
    await pass(20)
    expect(await outcomes()).toEqual(['needs_recovery', 'paid'])
  })
})

describe('without a signer', () => {
  it('gives the SDK the same options as before', () => {
    makeSwapClient(wallet, 'regtest')
    const config = mocks.configs.at(-1)!
    expect(config.wallet).toBe(wallet)
    expect(Object.keys(config)).toEqual(['wallet', 'repository', 'discovery', 'policy', 'corridors', 'emulatorPubkey'])
  })
})
