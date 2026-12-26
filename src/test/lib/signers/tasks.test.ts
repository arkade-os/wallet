// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  agree,
  assetSwapRepository,
  balance,
  cancelled,
  card,
  client,
  close,
  connect,
  LATE,
  open,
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
import { RestOperatorProvider } from '@arkade-os/sdk'
import type { SwapRecord } from '@arkade-os/swap'
import { InterruptedSendError, PaymentUnknownError } from '../../../lib/signers/swaps'
import { findSwapWork, listSignerTasks } from '../../../lib/signers/tasks'
import { SignerError, type SignerTask } from '../../../lib/signers/types'
import { HOUR, pass, REFUND_AFTER, START } from './arkadeWorld'

useWalletWithCard()

/** The list must never ask for the card. */
const tasks = async (joinsBatchSwap = true): Promise<SignerTask[]> => {
  const before = card.signatures
  const list = await listSignerTasks(wallet, client, joinsBatchSwap)
  expect(card.signatures).toBe(before)
  return list
}
const kinds = async (joinsBatchSwap?: boolean) => (await tasks(joinsBatchSwap)).map(({ kind }) => kind)
const run = async (kind: SignerTask['kind']) => (await tasks()).find((task) => task.kind === kind)!.run()

/** The app was closed before the answer of the operator to a payment arrived. */
const interrupt = async (pay: () => Promise<unknown>, meanwhile = () => {}) => {
  world.losesAnswer = true
  await expect(pay()).rejects.toThrow(PaymentUnknownError)
  card.refuse = () => new SignerError('refused')
  await close()
  meanwhile()
  await open()
  await pass(1)
  await wallet.deferPendingTxRecovery()
}
const interruptPayment = (meanwhile?: () => void) => interrupt(payInvoice, meanwhile)
const fundSwept = (...values: number[]) =>
  values.forEach((value) => world.fund(wallet.defaultContractScript, value, { isSwept: true }))

describe('the list', () => {
  it('is empty while nothing waits', async () => {
    await payInvoice()
    expect(await tasks()).toEqual([])
  })

  it('keeps its order, and one that cannot be read does not hide the others', async () => {
    await payInvoice(OTHER_PREIMAGE)
    fundSwept(5000)
    world.deposit(await wallet.getBoardingAddress(), 5000, 100)
    await interruptPayment(world.replaceOperatorKey)
    await travelTo(LATE)
    expect(await kinds()).toEqual(['interrupted-send', 'swaps', 'recover-coins', 'expired-deposit', 'operator-key'])
    vi.spyOn(wallet, 'getSpendableVtxos').mockRejectedValue(new Error('no network'))
    expect(await kinds()).toEqual(['interrupted-send', 'swaps', 'expired-deposit', 'operator-key'])
  })
})

describe('an interrupted send', () => {
  it('waits until every signature is made, and its payment goes on', async () => {
    await interruptPayment()
    expect(await kinds()).toEqual(['interrupted-send'])
    // The proof that the wallet owns its coins takes one signature for each of them and one for its message.
    for (const made of [0, 7]) {
      card.signatures = 0
      card.refuse = (nth) => (nth >= made ? cancelled() : undefined)
      await expect(run('interrupted-send')).rejects.toBeInstanceOf(SignerError)
      expect(card.signatures).toBe(made)
      expect(await kinds()).toEqual(['interrupted-send'])
      await expect(payInvoice(OTHER_PREIMAGE)).rejects.toThrow(InterruptedSendError)
    }
    card.refuse = agree
    await run('interrupted-send')
    expect(await tasks()).toEqual([])
    expect(world.calls).toEqual(['submit'])

    world.payInvoice()
    await pass(20)
    expect(await outcomes()).toEqual(['paid'])
    await payInvoice(OTHER_PREIMAGE)
  })

  it('comes back when nobody takes its payment', async () => {
    await interruptPayment()
    card.refuse = agree
    await run('interrupted-send')
    await travelTo(LATE)
    expect(await outcomes()).toEqual(['refunded'])
    expect(world.calls).toEqual(['submit', 'submit'])
  })

  it('comes back when it is finished long after its refund was due', async () => {
    await interruptPayment(() => vi.setSystemTime(LATE * 1000))
    await travelTo(LATE)
    expect(await outcomes()).toEqual(['needs_recovery'])
    card.refuse = agree
    await run('interrupted-send')
    await pass(20)
    expect(await outcomes()).toEqual(['refunded'])
    expect(world.calls).toEqual(['submit', 'submit'])
    expect(balance()).toBe(18_000)
  })

  it('comes back from an offer that lapsed as soon as there is a new swap client', async () => {
    const quote = await quoteDollars()
    await interrupt(
      () => client.accept(quote),
      () => vi.setSystemTime((START + 5 * HOUR) * 1000),
    )
    card.refuse = agree
    await run('interrupted-send')
    await client[Symbol.asyncDispose]()
    await connect().start()
    for (let i = 0; i < 3; i++) await pass(10)
    expect(await outcomes()).toEqual(['cancelled'])
    expect(balance()).toBe(18_000)
  })

  it('says how many signatures it needs when the operator has finished it already', async () => {
    await interruptPayment(world.finishPending)
    const [task] = await tasks()
    card.signatures = 0
    card.refuse = agree
    await task.run()
    expect(card.signatures).toBe(task.signatures)
  })

  it('waits while the operator cannot be reached', async () => {
    await interruptPayment()
    card.refuse = agree
    world.offline = true
    await expect(run('interrupted-send')).rejects.toThrow()
    world.offline = false
    expect(await kinds()).toEqual(['interrupted-send'])
  })
})

describe('swaps', () => {
  it('has a refund as soon as its time has passed on the chain', async () => {
    card.refuse = refuseSwaps
    await payInvoice()
    await travelTo(START + REFUND_AFTER + HOUR / 2)
    expect(await outcomes()).toEqual(['needs_recovery'])
    expect(await tasks()).toEqual([])
    world.chainLag = 0
    const [task, ...others] = await tasks()
    expect(others).toEqual([])
    expect(task).toMatchObject({ kind: 'swaps', swaps: true, deadline: undefined })

    card.signatures = 0
    card.refuse = agree
    await task.run()
    expect(card.signatures).toBe(task.signatures)
    expect(await tasks()).toEqual([])
    expect(await outcomes()).toEqual(['refunded'])
  })

  it('has a Lightning payment that arrived, with the time at which its sender can take it back', async () => {
    card.refuse = refuseSwaps
    const request = await client.receive({ amount: 4950n, via: 'lightning' })
    await pass(20)
    expect(await tasks()).toEqual([])
    expect(await findSwapWork(wallet, client, request.id)).toBeUndefined()
    world.fundReceive()
    await pass(20)
    const [task] = await tasks()
    expect(task).toMatchObject({ kind: 'swaps', deadline: START + REFUND_AFTER })
    expect(await findSwapWork(wallet, client, 'rfq:other')).toBeUndefined()
    expect(await findSwapWork(wallet, client, request.id)).toMatchObject({ deadline: START + REFUND_AFTER })

    card.signatures = 0
    card.refuse = agree
    await task.run()
    expect(card.signatures).toBe(task.signatures)
    expect(await tasks()).toEqual([])
    expect(await outcomes()).toEqual(['claimed'])
  })

  it('leaves out a Lightning payment that arrives without help, and one that came too late', async () => {
    await client.receive({ amount: 4950n, via: 'lightning' })
    world.fundReceive()
    const seen: string[][] = []
    card.refuse = async (_nth, by) => {
      if (by === 'swaps') seen.push(await kinds())
      return undefined
    }
    await pass(20)
    expect(await outcomes()).toEqual(['claimed'])
    expect(seen).toEqual([[], []])

    card.refuse = refuseSwaps
    await client.receive({ amount: 4950n, via: 'lightning' })
    world.fundReceive()
    await travelTo(START + REFUND_AFTER + 1.5 * HOUR)
    expect(await outcomes()).toEqual(['claimed', 'needs_recovery'])
    expect(await tasks()).toEqual([])
  })

  it('leaves out a payment to the Bitcoin chain, which the operator finishes without the card', async () => {
    const quote = await quoteInvoice()
    await client.accept(quote)
    const record = { ...(await stored(quote))!, kind: 'onchain_send', state: 'claimable' } as SwapRecord
    await assetSwapRepository.saveSwapRecord(record)
    expect(await tasks()).toEqual([])
  })

  it('has an offer that nobody took', async () => {
    card.refuse = refuseSwaps
    await client.accept(await quoteDollars())
    await travelTo(START + 2 * HOUR)
    const [task] = await tasks()
    expect(task).toMatchObject({ kind: 'swaps', deadline: undefined })
    card.refuse = cancelled
    await expect(task.run()).rejects.toMatchObject({ kind: 'cancelled' })
    expect(await kinds()).toEqual(['swaps'])

    card.signatures = 0
    card.refuse = agree
    await task.run()
    expect(card.signatures).toBe(task.signatures)
    expect(await tasks()).toEqual([])
    expect(await outcomes()).toEqual(['cancelled'])
  })

  it('keeps all of them when the card goes away', async () => {
    card.refuse = refuseSwaps
    await payInvoice()
    await payInvoice(OTHER_PREIMAGE)
    await travelTo(LATE)
    const [task] = await tasks()
    card.signatures = 0
    card.refuse = (nth) => (nth ? cancelled() : undefined)
    await expect(task.run()).rejects.toMatchObject({ kind: 'cancelled' })
    expect(await tasks()).toMatchObject([{ kind: 'swaps', signatures: task.signatures }])
    card.refuse = agree
    card.signatures = 0
    await task.run()
    expect(card.signatures).toBe(task.signatures)
    expect(await outcomes()).toEqual(['refunded', 'refunded'])
  })

  it('finishes a refund whose last try had begun before, after an earlier cancel', async () => {
    card.refuse = refuseSwaps
    await payInvoice()
    await travelTo(LATE)
    card.refuse = cancelled
    await expect(run('swaps')).rejects.toMatchObject({ kind: 'cancelled' })
    card.refuse = refuseSwaps
    const getInfo = vi.mocked(RestOperatorProvider.prototype.getInfo)
    const answer = getInfo.getMockImplementation()!
    let goOn = () => {}
    getInfo.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (goOn = resolve))
      return answer()
    })
    await pass(6)
    const running = run('swaps')
    await pass(3)
    goOn()
    await pass(1)
    card.refuse = agree
    await pass(30)
    await running
    expect(await outcomes()).toEqual(['refunded'])
  })

  it('waits while an interrupted send does', async () => {
    card.refuse = refuseSwaps
    await payInvoice(OTHER_PREIMAGE)
    await interruptPayment()
    await travelTo(LATE)
    await wallet.deferPendingTxRecovery()
    expect(await kinds()).toEqual(['interrupted-send', 'swaps'])
    card.signatures = 0
    await expect(run('swaps')).rejects.toThrow(InterruptedSendError)
    expect(card.signatures).toBe(0)
  })

  it('leaves out money that no signature gets back, because the operator swept it', async () => {
    card.refuse = refuseSwaps
    await payInvoice()
    await travelTo(LATE)
    expect(await kinds()).toEqual(['swaps'])
    world.coinsAt(world.lockups[0].script.pkScript)[0].isSwept = true
    expect(await tasks()).toEqual([])
  })

  it('stays on the list when its coins cannot be counted', async () => {
    card.refuse = refuseSwaps
    await client.accept(await quoteDollars())
    await travelTo(START + 2 * HOUR)
    world.offline = true
    expect(await tasks()).toMatchObject([{ kind: 'swaps', signatures: undefined }])
  })
})

describe('swept coins', () => {
  it('come back, even if the card goes away once the operator knows about them', async () => {
    fundSwept(5000, 7000)
    const [task, ...others] = await tasks(false)
    expect(others).toEqual([])
    expect(task).toMatchObject({ kind: 'recover-coins', swaps: false })
    card.refuse = () => (world.calls.includes('register') ? cancelled() : undefined)
    await task.run()
    expect(card.signatures).toBe(task.signatures)
    expect(world.calls).toEqual(['register'])
    expect(await tasks()).toEqual([])
    expect(balance()).toBe(30_000)
  })

  it('stay on the list after a cancel', async () => {
    fundSwept(5000)
    card.refuse = cancelled
    await expect(run('recover-coins')).rejects.toMatchObject({ kind: 'cancelled' })
    expect(world.calls).toEqual([])
    expect(await kinds()).toEqual(['recover-coins'])
  })

  it('come back ten at a time, the biggest ones first', async () => {
    fundSwept(...Array.from({ length: 12 }, (_, i) => 1000 + i))
    expect((await tasks())[0].signatures).toBe(22)
    await run('recover-coins')
    expect(world.coins.filter(({ isSwept, isSpent }) => isSwept && !isSpent).map(({ value }) => value)).toEqual([
      1000, 1001,
    ])
    expect((await tasks())[0].signatures).toBe(6)
  })

  it('come back within the limit of the operator, without its fees', async () => {
    world.info = {
      ...world.info,
      vtxoMaxAmount: 10_000n,
      fees: { ...world.info.fees, intentFee: { offchainInput: '100.0', offchainOutput: '20.0' } },
    }
    await restart()
    fundSwept(12_000, 6000, 5000, 3000)
    await run('recover-coins')
    expect(world.coins.at(-1)).toMatchObject({ value: 8780, isSwept: false })
  })

  it('are left out when they are not worth it', async () => {
    fundSwept(329)
    expect(await tasks()).toEqual([])
  })
})

describe('an expired deposit', () => {
  it('goes back to the owner', async () => {
    const address = await wallet.getBoardingAddress()
    world.deposit(address, 5000, 2)
    expect(await tasks()).toEqual([])
    world.deposit(address, 5000, 100)
    const [task, ...others] = await tasks(false)
    expect(others).toEqual([])
    expect(task).toMatchObject({ kind: 'expired-deposit', swaps: false, signatures: 1 })
    card.refuse = cancelled
    await expect(task.run()).rejects.toMatchObject({ kind: 'cancelled' })
    expect(await kinds()).toEqual(['expired-deposit'])
    card.refuse = agree
    await task.run()
    expect(card.signatures).toBe(1)
    expect(world.calls).toEqual(['broadcast'])
    expect(await tasks()).toEqual([])
  })

  it('is left out when the fee takes too much of it', async () => {
    world.deposit(await wallet.getBoardingAddress(), 400, 100)
    expect(await tasks()).toEqual([])
  })
})

describe('a new key of the operator', () => {
  it('gets all coins without a batch swap', async () => {
    world.replaceOperatorKey()
    await restart()
    const [task, ...others] = await tasks(false)
    expect(others).toEqual([])
    expect(task).toMatchObject({ kind: 'operator-key', swaps: false, signatures: 12 })
    card.refuse = cancelled
    await expect(task.run()).rejects.toMatchObject({ kind: 'cancelled' })
    expect(await kinds()).toEqual(['operator-key'])
    card.refuse = agree
    await task.run()
    expect(card.signatures).toBe(12)
    expect(world.calls).toEqual(['submit'])
    expect(await tasks()).toEqual([])
  })

  it('gets a deposit with a batch swap that needs the card, so a phone does not offer it', async () => {
    world.deposit(await wallet.getBoardingAddress(), 5000, 2)
    world.replaceOperatorKey()
    await restart()
    expect(await kinds(false)).toEqual([])
    const late: number[] = []
    card.refuse = (nth) => void (world.calls.includes('register') && late.push(nth))
    await run('operator-key')
    expect(world.calls).toEqual(['submit', 'register', 'commitment'])
    expect(late).toHaveLength(1)
    expect(await tasks()).toEqual([])
  })

  it('gets nothing on a phone when a deposit arrived after the list was read', async () => {
    const oldAddress = await wallet.getBoardingAddress()
    world.replaceOperatorKey()
    await restart()
    const [task] = await tasks(false)
    world.deposit(oldAddress, 5000, 2)
    await expect(task.run()).rejects.toMatchObject({ kind: 'failed' })
    expect(world.calls).toEqual([])
  })

  it('gets the coins on a phone, too, when no deposit under the old one can be moved any more', async () => {
    world.deposit(await wallet.getBoardingAddress(), 400, 100)
    world.replaceOperatorKey()
    await restart()
    world.deposit(await wallet.getBoardingAddress(), 5000, 2)
    expect(await kinds(false)).toEqual(['operator-key'])
    await run('operator-key')
    expect(world.calls).toEqual(['submit'])
    expect(await tasks()).toEqual([])
  })

  it('is not called done when the operator takes no coin of this size', async () => {
    world.info = { ...world.info, vtxoMaxAmount: 1000n }
    world.replaceOperatorKey()
    await restart()
    await expect(run('operator-key')).rejects.toMatchObject({ kind: 'failed' })
    expect(world.calls).toEqual([])
    expect(await kinds()).toEqual(['operator-key'])
  })

  it('waits while an interrupted send does', async () => {
    await interruptPayment(world.replaceOperatorKey)
    await expect(run('operator-key')).rejects.toThrow(InterruptedSendError)
    expect(world.calls).toEqual(['submit'])
  })
})
