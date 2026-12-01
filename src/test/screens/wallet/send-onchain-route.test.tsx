import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { makeHandle, type NetworkName } from '@arkade-os/sdk'
import { btcOn } from '@arkade-os/swap'
import { PRICING_BUDGET_MS } from '../../../lib/sendRouter'
import SendDetails from '../../../screens/Wallet/Send/Details'
import { readAllTransactionActivityMetadata } from '../../../lib/storage'
import { readOnchainSendPreference, saveOnchainSendPreference } from '../../../lib/openOfferPolicy'
import { readSolverRouting, saveSolverRouting } from '../../../lib/solverRouting'
import { InsufficientFundsError } from '../../../lib/operator'
import { Unit } from '../../../lib/types'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FeesContext } from '../../../providers/fees'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext, type SendInfo } from '../../../providers/flow'
import { LimitsContext } from '../../../providers/limits'
import { SwapsContext } from '../../../providers/swaps'
import { NavigationContext } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockLimitsContextValue,
  mockNavigationContextValue,
  mockSvcWallet,
  mockWalletContextValue,
} from '../mocks'

const collaborativeExitWithFees = vi.fn<
  (wallet: unknown, input: number, output: number, address: string) => Promise<string>
>(async () => 'exit-txid')
vi.mock('../../../lib/operator', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/operator')>()),
  collaborativeExitWithFees: (...args: Parameters<typeof collaborativeExitWithFees>) =>
    collaborativeExitWithFees(...args),
}))

/** Readable without waiting out the animation the error renders behind. */
const consoleError = vi.fn()
vi.mock('../../../lib/logs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/logs')>()),
  consoleError: (...args: unknown[]) => consoleError(...args),
}))

/** Built from the request, as the real router is: the exit rail must pay
 *  whatever address it was asked to, or the last test below proves nothing. */
let optionsFor: (req: { raw: string; amount?: number }, onchainSolverId?: string) => unknown[] = () => []
/** The router the driving tab hands the screen, stubbed at the context seam. */
const onchainPaymentRouteCandidates =
  vi.fn<(address: string, amount: number) => Promise<{ id: string; name: string }[]>>()
const swaps = {
  onchainPaymentRouteCandidates,
  sendRouter: async ({ onchainSolverId }: { onchainSolverId?: string } = {}) => ({
    options: async (req: { raw: string; amount?: number }) => optionsFor(req, onchainSolverId),
  }),
}

const ADDRESS = 'bcrt1qv9zftxjdep9x3sq85aguvd3d4n7dj4ytnf4ez7'
const OTHER = 'bcrt1pq6gt72nxevsxk5fwl3h2sx56jeah6qfzh98mksxyakkg5l0q65gsa27khh'
const FEE = 500

/** Real handles: a swap rail emits `sent` and stays open, as `swapHandle` does. */
const fundedHandle = (result: any) =>
  makeHandle(result.railId, async (emit) => {
    emit({ status: 'sent', result })
    return await new Promise<any>(() => {})
  })
const settledHandle = (result: any) =>
  makeHandle(result.railId, async (emit) => {
    emit({ status: 'settled', result })
    return result
  })

/** A solver option whose quote is whatever the test says. `send()` records the
 *  call so a refusal is distinguishable from a spend. */
const solverOption = (quote: { amount: number; total: number; meta?: Record<string, unknown> }, sent: () => void) => ({
  railId: 'onchain-swap',
  quote: async () => ({
    railId: 'onchain-swap',
    ...quote,
    fee: quote.total - quote.amount,
    send: async () => {
      sent()
      return fundedHandle({ railId: 'onchain-swap', swapId: 'rfq-1' })
    },
  }),
})

/** Cheap when the screen prices the send, dearer when it comes to spend — the
 *  only way left for a rail to ask for more than the user was shown. */
const solverThatGetsDearer = (
  preview: { amount: number; total: number },
  spend: { amount: number; total: number },
  sent: () => void,
) => {
  let quotes = 0
  return () => ({
    railId: 'onchain-swap',
    quote: async () => {
      const quote = quotes++ === 0 ? preview : spend
      return {
        railId: 'onchain-swap',
        ...quote,
        fee: quote.total - quote.amount,
        send: async () => {
          sent()
          return fundedHandle({ railId: 'onchain-swap', swapId: 'rfq-1' })
        },
      }
    },
  })
}

const failingSolverOption = (reason: string) => ({
  railId: 'onchain-swap',
  quote: async () => ({
    railId: 'onchain-swap',
    amount: 10_000,
    fee: 500,
    total: 10_500,
    send: async () =>
      makeHandle('onchain-swap', async () => {
        throw new Error(reason)
      }),
  }),
})

const exitOption = (req: { raw: string; amount?: number }, fee = FEE) => ({
  railId: 'onchain',
  quote: async (): Promise<any> => {
    const amount = req.amount!
    return {
      railId: 'onchain',
      amount,
      fee,
      total: amount + fee,
      send: async () => {
        const txid = await collaborativeExitWithFees(mockSvcWallet as never, amount + fee, amount, req.raw)
        return settledHandle({ railId: 'onchain', txid })
      },
    }
  },
})

const satsConfig = {
  ...mockConfigContextValue,
  config: { ...mockConfigContextValue.config, unit: Unit.SATS },
  useFiat: false,
}

const renderSign = (
  sendInfo: SendInfo,
  {
    limits = mockLimitsContextValue,
    outputFee = FEE,
    config = mockConfigContextValue,
    setSendInfo = mockFlowContextValue.setSendInfo,
    appIntent = mockFlowContextValue.appIntent,
    setAppIntent = mockFlowContextValue.setAppIntent,
    intentFee = undefined as Record<string, string> | undefined,
    svcWallet = mockSvcWallet as object,
    availableBalance = mockWalletContextValue.availableBalance,
  } = {},
) =>
  render(
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <ConfigContext.Provider value={config}>
        <FiatContext.Provider value={mockFiatContextValue}>
          <OperatorContext.Provider value={mockOperatorContextValue}>
            <FeesContext.Provider
              value={{ calcOnchainOutputFee: () => outputFee, intentFee: () => intentFee } as never}
            >
              <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo, setSendInfo, appIntent, setAppIntent }}>
                <WalletContext.Provider
                  value={{
                    ...mockWalletContextValue,
                    balance: 1_000_000,
                    availableBalance,
                    svcWallet: svcWallet as never,
                  }}
                >
                  <SwapsContext.Provider value={swaps as never}>
                    <LimitsContext.Provider value={limits}>
                      <SendDetails />
                    </LimitsContext.Provider>
                  </SwapsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FeesContext.Provider>
          </OperatorContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>,
  )

const sign = async () => {
  const button = await screen.findByText('Tap to Sign')
  fireEvent.click(button)
}

/** The error `handleError` was given, ignoring the other things that log. */
const sendFailure = () => consoleError.mock.calls.find((c) => c[1] === 'error sending payment')?.[0]

describe('signing an on-chain send', () => {
  beforeEach(() => {
    localStorage.clear()
    collaborativeExitWithFees.mockClear()
    consoleError.mockClear()
    onchainPaymentRouteCandidates.mockReset().mockResolvedValue([])
    optionsFor = () => []
  })

  it('retains the exact tagged swap id with its funding result before settlement', async () => {
    const sent = vi.fn()
    const setSendInfo = vi.fn()
    optionsFor = () => [
      {
        railId: 'onchain-swap',
        quote: async () => ({
          railId: 'onchain-swap',
          amount: 10_000,
          fee: 500,
          total: 10_500,
          send: async () => {
            sent()
            return fundedHandle({ railId: 'onchain-swap', swapId: 'rfq:owned', txid: 'funding-txid' })
          },
        }),
      },
    ]
    renderSign({ address: ADDRESS, satoshis: 10_000 }, { setSendInfo })
    await sign()
    await waitFor(() =>
      expect(setSendInfo).toHaveBeenCalledWith(
        expect.objectContaining({ swapId: 'rfq:owned', txid: 'funding-txid', railId: 'onchain-swap' }),
      ),
    )
    expect(sent).toHaveBeenCalledOnce()
    expect(collaborativeExitWithFees).not.toHaveBeenCalled()
  })

  it.each(['original', 'manual', 'already-bound'] as const)(
    'binds only the original app send and preserves an existing commitment (%s)',
    async (kind) => {
      const request = `bitcoin:${ADDRESS}`
      const appIntent = {
        status: 'send' as const,
        request,
        callback: 'https://app.example/return',
        ...(kind === 'already-bound' ? { committedOnchain: { swapId: 'rfq:older', fundingTxid: 'older-txid' } } : {}),
      }
      const setAppIntent = vi.fn()
      optionsFor = () => [
        {
          railId: 'onchain-swap',
          quote: async () => ({
            railId: 'onchain-swap',
            amount: 10_000,
            fee: 500,
            total: 10_500,
            send: async () => fundedHandle({ railId: 'onchain-swap', swapId: 'rfq:owned', txid: 'funding-txid' }),
          }),
        },
      ]
      const setSendInfo = vi.fn()
      renderSign(
        { address: ADDRESS, satoshis: 10_000, recipient: kind === 'manual' ? `bitcoin:${OTHER}` : request },
        { appIntent, setAppIntent, setSendInfo },
      )
      await sign()
      await waitFor(() => expect(setSendInfo).toHaveBeenCalledWith(expect.objectContaining({ swapId: 'rfq:owned' })))
      if (kind === 'original')
        expect(setAppIntent).toHaveBeenCalledExactlyOnceWith({
          ...appIntent,
          committedOnchain: { swapId: 'rfq:owned', fundingTxid: 'funding-txid' },
        })
      else expect(setAppIntent).not.toHaveBeenCalled()
    },
  )

  it('names the UTXO limit rather than blaming routing when on-chain sends are not permitted', async () => {
    const consulted = vi.fn((req: { raw: string; amount?: number }) => [exitOption(req)])
    optionsFor = consulted
    renderSign(
      { address: ADDRESS, satoshis: 10_000 },
      { limits: { ...mockLimitsContextValue, utxoTxsAllowed: () => false } },
    )
    await sign()

    await waitFor(() => expect(sendFailure()).toBeDefined())
    expect(String(sendFailure())).toMatch(/not permitted/i)
    expect(consulted).not.toHaveBeenCalled()
  })

  it('keeps the reviewed exit even if a solver becomes available at funding time', async () => {
    const sent = vi.fn()
    let asked = 0
    optionsFor = (req) =>
      asked++ === 0 ? [exitOption(req, 0)] : [solverOption({ amount: 22_000, total: 22_709 }, sent), exitOption(req, 0)]
    renderSign({ address: ADDRESS, satoshis: 22_000 }, { outputFee: 0, config: satsConfig })
    await sign()

    await waitFor(() => expect(collaborativeExitWithFees).toHaveBeenCalledTimes(1))
    expect(sent).not.toHaveBeenCalled()
    expect(asked).toBe(1)
  })

  /** Before the budget, a silent rail held Tap to Sign for the RFQ's 30s. */
  it('offers the signature at its own deadline rather than waiting out a silent rail', async () => {
    vi.useFakeTimers()
    try {
      optionsFor = (req) => [{ railId: 'onchain-swap', quote: () => new Promise(() => {}) }, exitOption(req)]
      renderSign({ address: ADDRESS, satoshis: 10_000 })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PRICING_BUDGET_MS)
      })

      expect(screen.getByText('Tap to Sign')).toBeTruthy()
      expect(screen.queryByText('Getting quote')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('pays the collaborative exit when no solver rail survived', async () => {
    optionsFor = (req) => [exitOption(req)]
    renderSign({ address: ADDRESS, satoshis: 10_000 })
    await sign()

    await waitFor(() => expect(collaborativeExitWithFees).toHaveBeenCalledTimes(1))
    // 10_000 typed = what ARRIVES; the output fee goes on top.
    expect(collaborativeExitWithFees).toHaveBeenCalledWith(expect.anything(), 10_500, 10_000, ADDRESS)
  })

  it('never funds a rail quoting a different recipient amount than the screen showed', async () => {
    const sent = vi.fn()
    optionsFor = (req) => [solverOption({ amount: 9_000, total: 10_000 }, sent), exitOption(req)]
    renderSign({ address: ADDRESS, satoshis: 10_000 })
    await sign()

    await waitFor(() => expect(collaborativeExitWithFees).toHaveBeenCalledTimes(1))
    expect(sent).not.toHaveBeenCalled()
  })

  // From mutinynet, where the exit rail's output fee is 0:
  // `quote pays 40000 for 40754, screen shows 40000 for 40000`.
  it('funds a solver that charges on top, having shown that total before signing', async () => {
    const sent = vi.fn()
    optionsFor = (req) => [solverOption({ amount: 40_000, total: 40_754 }, sent), exitOption(req, 0)]
    renderSign({ address: ADDRESS, satoshis: 40_000 }, { outputFee: 0, config: satsConfig })

    expect(await screen.findByTestId('Total')).toHaveTextContent(/40.?754/)
    expect(screen.getByTestId('Network fees')).toHaveTextContent(/754/)
    await sign()

    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    expect(collaborativeExitWithFees).not.toHaveBeenCalled()
  })

  it('remembers the exit picked in Change route after the wallet funds it', async () => {
    const network = mockOperatorContextValue.operatorInfo.network
    const sent = vi.fn()
    optionsFor = (req) => [solverOption({ amount: 10_000, total: 10_530 }, sent), exitOption(req)]
    let settleExit!: (txid: string) => void
    collaborativeExitWithFees.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settleExit = resolve
        }),
    )
    renderSign({ address: ADDRESS, satoshis: 10_000 })

    const change = await screen.findByRole('button', { name: 'Change route' })
    expect(screen.queryByRole('checkbox', { name: 'Remember this next time' })).not.toBeInTheDocument()
    fireEvent.click(change)
    const picker = within(await screen.findByRole('dialog', { name: 'Change route' }))
    fireEvent.click(picker.getByRole('checkbox', { name: 'Remember this next time' }))
    fireEvent.click(picker.getByRole('button', { name: /Collaborative exit/ }))
    expect(readOnchainSendPreference(network)).toBe('solver')

    await sign()
    await waitFor(() => expect(collaborativeExitWithFees).toHaveBeenCalledOnce())
    expect(readOnchainSendPreference(network)).toBe('solver')
    await act(async () => settleExit('exit-txid'))
    await waitFor(() => expect(readOnchainSendPreference(network)).toBe('exit'))
    expect(sent).not.toHaveBeenCalled()
  })

  it.each([
    { action: 'remembers', keepPreference: true },
    { action: 'does not remember after clearing the checkbox for', keepPreference: false },
  ])('$action the selected Bitcoin provider after funding', async ({ keepPreference }) => {
    const network = mockOperatorContextValue.operatorInfo.network as NetworkName
    const direction = JSON.stringify([network, btcOn('arkade', network), btcOn('bitcoin', network)])
    const original = { providerName: 'Harbor', providerId: 'harbor' }
    const selected = { providerName: 'My solver', providerId: 'custom' }
    const originalSent = vi.fn()
    const selectedSent = vi.fn()
    const consulted = vi.fn((req: { raw: string; amount?: number }, onchainSolverId?: string) => [
      onchainSolverId === selected.providerId
        ? solverOption({ amount: 10_000, total: 10_560, meta: selected }, selectedSent)
        : solverOption({ amount: 10_000, total: 10_530, meta: original }, originalSent),
      exitOption(req),
    ])
    optionsFor = consulted
    onchainPaymentRouteCandidates.mockResolvedValue(
      [original, selected].map(({ providerId, providerName }) => ({
        id: providerId,
        name: providerName,
      })),
    )
    saveOnchainSendPreference(network, 'exit')
    saveSolverRouting(network, direction, { mode: 'cost', priority: [original.providerId] })
    renderSign({ address: ADDRESS, satoshis: 10_000 }, { config: satsConfig })

    expect(await screen.findByTestId('Solver')).toHaveTextContent(original.providerName)
    fireEvent.click(screen.getByRole('button', { name: 'Change route' }))
    expect(screen.queryByText('About these offers')).not.toBeInTheDocument()
    const picker = within(await screen.findByRole('dialog', { name: 'Change route' }))
    expect(picker.getByText(original.providerName)).toBeVisible()
    fireEvent.click(picker.getByRole('checkbox', { name: 'Remember this next time' }))
    fireEvent.click(await picker.findByRole('button', { name: selected.providerName }))

    expect(await screen.findByTestId('Solver')).toHaveTextContent(selected.providerName)
    expect(screen.getByTestId('Total')).toHaveTextContent(/10.?560/)
    expect(consulted).toHaveBeenLastCalledWith({ raw: ADDRESS, amount: 10_000 }, selected.providerId)
    expect(readOnchainSendPreference(network)).toBe('exit')
    expect(readSolverRouting(network, direction).preferFirst).toBeUndefined()

    fireEvent.click(screen.getByRole('button', { name: 'Change route' }))
    const selectedPicker = within(await screen.findByRole('dialog', { name: 'Change route' }))
    const remember = selectedPicker.getByRole('checkbox', { name: 'Remember this next time' })
    expect(remember).toBeChecked()
    if (!keepPreference) fireEvent.click(remember)
    fireEvent.click(selectedPicker.getByRole('button', { name: 'Close' }))

    await sign()
    await waitFor(() => expect(selectedSent).toHaveBeenCalledOnce())
    expect(readSolverRouting(network, direction)).toMatchObject({
      mode: 'cost',
      priority: [original.providerId],
    })
    expect(readSolverRouting(network, direction).preferFirst).toBe(keepPreference ? selected.providerId : undefined)
    expect(readOnchainSendPreference(network)).toBe(keepPreference ? 'solver' : 'exit')
    expect(originalSent).not.toHaveBeenCalled()
  })

  it('funds the reviewed quote even if a fresh quote would ask for a higher total', async () => {
    const sent = vi.fn()
    const solver = solverThatGetsDearer({ amount: 40_000, total: 40_754 }, { amount: 40_000, total: 41_000 }, sent)
    const option = solver()
    const quote = vi.spyOn(option, 'quote')
    optionsFor = () => [option]
    const setSendInfo = vi.fn()
    renderSign({ address: ADDRESS, satoshis: 40_000 }, { outputFee: 0, config: satsConfig, setSendInfo })

    expect(await screen.findByTestId('Total')).toHaveTextContent(/40.?754/)
    await sign()

    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    expect(quote).toHaveBeenCalledTimes(1)
    expect(setSendInfo).toHaveBeenCalledWith(expect.objectContaining({ total: 40_754 }))
    expect(collaborativeExitWithFees).not.toHaveBeenCalled()
    expect(sendFailure()).toBeUndefined()
  })

  it('does not offer signing when the only rail cannot fund the quote', async () => {
    optionsFor = () => [
      {
        railId: 'onchain',
        quote: async () => {
          throw new InsufficientFundsError()
        },
      },
    ]
    renderSign({ address: ADDRESS, satoshis: 10_000 })

    expect(await screen.findByText('No provider could quote this payment.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Tap to Sign' })).toBeNull()
    expect(consoleError.mock.calls.some(([error]) => error instanceof InsufficientFundsError)).toBe(true)
    expect(collaborativeExitWithFees).not.toHaveBeenCalled()
  })

  describe('when the exit cannot pay the intent fees on top of the amount', () => {
    const boarded = {
      txid: 'boarded',
      vout: 0,
      value: 100_000,
      isSwept: false,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 7 * 86_400_000),
    }
    const renderBoarded = (satoshis: number, availableBalance: number, before: typeof optionsFor = () => []) => {
      optionsFor = (req) => [
        ...before(req),
        {
          railId: 'onchain',
          quote: async () => {
            if (req.amount! > 99_800) throw new InsufficientFundsError()
            return exitOption(req, 200).quote()
          },
        },
      ]
      renderSign(
        { address: ADDRESS, satoshis },
        {
          outputFee: 0,
          config: satsConfig,
          intentFee: { offchainInput: "inputType == 'vtxo' && now() - birth < 86400.0 ? amount * 0.002 : 0.0" },
          svcWallet: { ...mockSvcWallet, getSpendableVtxos: async () => [boarded] },
          availableBalance,
        },
      )
    }

    it('takes them out of a send-max', async () => {
      renderBoarded(100_000, 100_000)

      expect(await screen.findByText(/deducted from the amount/i)).toBeTruthy()
      expect(screen.getByTestId('Total')).toHaveTextContent(/100.?000/)
      await sign()

      await waitFor(() =>
        expect(collaborativeExitWithFees).toHaveBeenCalledWith(expect.anything(), 100_000, 99_800, ADDRESS),
      )
    })

    it('prices a send-max on the exit, not on a solver charging more than the balance', async () => {
      const sent = vi.fn()
      renderBoarded(100_000, 100_000, (req) => [
        solverOption({ amount: req.amount!, total: req.amount! + 5_000 }, sent),
      ])

      expect(await screen.findByText(/deducted from the amount/i)).toBeTruthy()
      expect(screen.getByTestId('Total')).toHaveTextContent(/100.?000/)
      await sign()

      await waitFor(() =>
        expect(collaborativeExitWithFees).toHaveBeenCalledWith(expect.anything(), 100_000, 99_800, ADDRESS),
      )
      expect(sent).not.toHaveBeenCalled()
    })

    it("takes a picked solver's fee out of a send-max", async () => {
      const sent = vi.fn()
      const harbor = { providerName: 'Harbor', providerId: 'harbor' }
      onchainPaymentRouteCandidates.mockResolvedValue([{ id: harbor.providerId, name: harbor.providerName }])
      renderBoarded(100_000, 100_000, (req) => [
        solverOption({ amount: req.amount!, total: req.amount! + 5_000, meta: harbor }, sent),
      ])

      fireEvent.click(await screen.findByRole('button', { name: 'Change route' }))
      const picker = within(await screen.findByRole('dialog', { name: 'Change route' }))
      fireEvent.click(await picker.findByRole('button', { name: harbor.providerName }))

      await waitFor(() => expect(screen.getByTestId('Network fees')).toHaveTextContent(/5.?000/))
      expect(screen.getByTestId('Total')).toHaveTextContent(/100.?000/)
      await sign()

      await waitFor(() => expect(sent).toHaveBeenCalledOnce())
      expect(collaborativeExitWithFees).not.toHaveBeenCalled()
    })

    it('refuses a specific amount before signing, with the fee and the most it can send', async () => {
      renderBoarded(99_999, 100_000)

      expect(await screen.findByText(/send up to 99,800 sats/i)).toBeTruthy()
      expect(screen.getByTestId('Network fees')).toHaveTextContent(/200/)
      expect(screen.getByTestId('Total')).toHaveTextContent(/100.?199/)
      expect(screen.queryByText('Tap to Sign')).toBeNull()
      expect(screen.queryByText(/deducted from the amount/i)).toBeNull()
      expect(collaborativeExitWithFees).not.toHaveBeenCalled()
    })
  })

  it('funds the solver when its quote is the send the screen is showing', async () => {
    const sent = vi.fn()
    optionsFor = (req) => [solverOption({ amount: 10_000, total: 10_500 }, sent), exitOption(req)]
    renderSign({ address: ADDRESS, satoshis: 10_000 })
    await sign()

    await waitFor(() => expect(sent).toHaveBeenCalledTimes(1))
    expect(collaborativeExitWithFees).not.toHaveBeenCalled()
  })

  // A rejection can mean a covenant that IS funded, so falling through to the
  // exit would pay the recipient twice.
  it('does not try the next rail after a send that may already have funded', async () => {
    const exitSent = vi.fn()
    optionsFor = (req) => [failingSolverOption('worker never replied'), { ...exitOption(req), sent: exitSent }]
    renderSign({ address: ADDRESS, satoshis: 10_000 })
    await sign()

    await waitFor(() => expect(sendFailure()).toBeDefined())
    expect(String(sendFailure())).toMatch(/worker never replied/i)
    expect(collaborativeExitWithFees).not.toHaveBeenCalled()
  })

  it('records the destination and fee at the funding, while the swap is still running', async () => {
    // On the terminal outcome this needed the payer still here minutes later.
    localStorage.clear()
    const sent = vi.fn()
    optionsFor = (req) => [
      {
        railId: 'onchain-swap',
        quote: async () => ({
          railId: 'onchain-swap',
          amount: 40_000,
          fee: 754,
          total: 40_754,
          send: async () => {
            sent()
            return fundedHandle({ railId: 'onchain-swap', swapId: 'rfq-1', txid: 'lockup-txid' })
          },
        }),
      },
      exitOption(req, 0),
    ]
    renderSign({ address: ADDRESS, satoshis: 40_000 }, { outputFee: 0, config: satsConfig })
    await sign()

    await waitFor(() => expect(readAllTransactionActivityMetadata()['lockup-txid']).toBeDefined())
    // Off the QUOTE, not the screen, whose exit fee here is 0.
    expect(readAllTransactionActivityMetadata()['lockup-txid']).toMatchObject({
      destination: ADDRESS,
      networkFee: 754,
    })
    expect(sendFailure()).toBeUndefined()
  })

  it('routes to the address the screen is showing, not one held from before', async () => {
    // The wrong-address regression (1b3481b), at the screen that moves the
    // money. The request is built from `sendInfo.address`, so a recipient
    // changed on the way back here is the one that gets paid.
    optionsFor = (req) => [exitOption(req)]
    renderSign({ address: OTHER, satoshis: 10_000 })
    await sign()

    await waitFor(() => expect(collaborativeExitWithFees).toHaveBeenCalledTimes(1))
    expect(collaborativeExitWithFees).toHaveBeenCalledWith(expect.anything(), 10_500, 10_000, OTHER)
  })
})
