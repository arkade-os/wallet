// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  agree,
  assetSwapRepository,
  cancelled,
  card,
  client,
  close,
  connect,
  LATE,
  open,
  optionsWithoutSigner,
  OTHER_PREIMAGE,
  outcomes,
  payInvoice,
  quoteDollars,
  quoteInvoice,
  refuseSwaps,
  restart,
  stored,
  travelTo,
  useWalletWithCard,
  wallet,
  world,
} from './walletWithCard'
import { sha256 } from '@noble/hashes/sha2.js'
import { ArkError, RestOperatorProvider } from '@arkade-os/sdk'
import { QuoteExpired, type Outcome } from '@arkade-os/swap'
import { RefundNotLocallyPossibleError } from '@arkade-os/swap/protocol'
import { guardSwapOperator, InterruptedSendError, PaymentUnknownError, runSwapWork } from '../../../lib/signers/swaps'
import { listSignerTasks } from '../../../lib/signers/tasks'
import { SignerError } from '../../../lib/signers/types'
import { sendOffChain } from '../../../lib/operator'
import { createSendRouter, fundedResult } from '../../../lib/sendRouter'
import { HOUR, invoiceFor, pass, PREIMAGE, START } from './arkadeWorld'

useWalletWithCard()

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
      await connect().start()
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

  it('is closed after a restart when its record could not be read at the end of the quote', async () => {
    const quote = await quoteInvoice()
    card.refuse = cancelled
    await expect(client.accept(quote)).rejects.toMatchObject({ kind: 'cancelled' })
    vi.spyOn(assetSwapRepository, 'getSwapRecord').mockRejectedValueOnce(new Error('no access'))
    await pass(world.quoteLife + 2)
    expect(await stored(quote)).toMatchObject({ fundingSend: 'unsent' })
    await restart()
    expect(await outcomes()).toEqual(['cancelled'])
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
    // This one does not go through the swap client.
    await expect(sendOffChain(wallet, 1000, await wallet.getAddress())).rejects.toThrow('recovery is required')
    card.refuse = cancelled
    for (world.offline of [true, false]) {
      await expect(client.accept(quote)).rejects.toThrow(PaymentUnknownError)
      expect(await stored(quote)).toMatchObject({ fundingSend: 'claimed' })
    }
    await expect(payInvoice()).rejects.toThrow(InterruptedSendError)
    world.finishPending()
    expect((await client.accept(quote)).fundingTxid).toEqual(expect.any(String))
    expect(world.calls).toEqual(['submit'])
  })

  it('is not called unsent when the card is asked after the operator got it', async () => {
    await restart(false)
    Object.defineProperty(wallet, 'oneShotSubmit', { value: false })
    const quote = await quoteInvoice()
    card.refuse = () => (world.calls.length ? cancelled() : undefined)
    await expect(client.accept(quote)).rejects.toThrow(PaymentUnknownError)
    expect(await stored(quote)).toMatchObject({ fundingSend: 'claimed' })
    expect(world.calls).toEqual(['submit'])
  })

  it('is not called unsent when the wallet fails after the operator got it', async () => {
    const quote = await quoteInvoice()
    const send = wallet.send.bind(wallet)
    vi.spyOn(wallet, 'send').mockImplementationOnce(async (...params) => {
      await send(...params)
      throw new Error('no space left')
    })
    await expect(client.accept(quote)).rejects.toThrow(PaymentUnknownError)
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
    // Coming back online cannot authorize recovery of an interrupted hardware payment.
    expect(await outcomes()).toEqual(['needs_recovery'])
    expect(world.calls).toEqual(['submit'])
    const [recovery] = await listSignerTasks(wallet, client, false)
    expect(recovery.kind).toBe('interrupted-send')
    await recovery.run()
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

  it.each(['getInfo', 'submitTx', 'finalizeTx'] as const)('can be tried again after a failed %s', async (step) => {
    const request = guardSwapOperator(wallet)[step] as () => Promise<unknown>
    const answer = vi.mocked(RestOperatorProvider.prototype[step])
    answer.mockRejectedValueOnce(new ArkError(0, 'something went wrong', 'INTERNAL_ERROR'))
    await expect(request()).rejects.toThrow(RefundNotLocallyPossibleError)
    answer.mockRejectedValueOnce(new ArkError(5, 'vtxo already spent', 'VTXO_ALREADY_SPENT'))
    await expect(request()).rejects.toThrow(ArkError)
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
    const config = optionsWithoutSigner()
    expect(config.wallet).toBe(wallet)
    expect(Object.keys(config)).toEqual(['wallet', 'repository', 'discovery', 'policy', 'corridors', 'emulatorPubkey'])
  })
})
