import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { WalletContext } from '../../providers/wallet'
import { FlowContext } from '../../providers/flow'
import { SwapsContext } from '../../providers/swaps'
import { ConfigContext } from '../../providers/config'
import { OperatorContext } from '../../providers/operator'
import { LimitsContext } from '../../providers/limits'
import { NavigationContext, Pages } from '../../providers/navigation'
import Home from '../../screens/Wallet/Index'
import SwapRailStatus from '../../screens/Wallet/Receive/SwapRail'
import Vtxos from '../../screens/Settings/Vtxos'
import NotesRedeem from '../../screens/Wallet/Notes/Redeem'
import { cardPayment } from './signerPayment'
import { ArkNote } from '@arkade-os/sdk'
import {
  mockWalletContextValue,
  mockFlowContextValue,
  mockConfigContextValue,
  mockOperatorContextValue,
  mockLimitsContextValue,
  mockNavigationContextValue,
} from './mocks'

const tasks = vi.hoisted(() => ({ listSignerTasks: vi.fn(), findSwapWork: vi.fn(), settle: vi.fn(), inputs: vi.fn() }))
vi.mock('../../lib/signers/tasks', () => tasks)
vi.mock('../../lib/operator', async (original) => ({
  ...(await original<typeof import('../../lib/operator')>()),
  getInputsToSettle: tasks.inputs,
  settleVtxos: tasks.settle,
}))
vi.mock('../../hooks/usePortfolioBalanceDisplay', () => ({ usePortfolioBalanceDisplay: () => ({}) }))
vi.mock('../../screens/Wallet/HomeHeader', () => ({ default: () => null }))
vi.mock('../../screens/Wallet/PortfolioHero', () => ({ default: () => null }))
vi.mock('../../screens/Wallet/HomeQuickActions', () => ({ default: () => null }))
vi.mock('../../screens/Wallet/AssetsSection', () => ({ default: () => null }))
vi.mock('../../screens/Wallet/UpsellsSection', () => ({ default: () => null }))
vi.mock('../../screens/Wallet/RecentActivitySection', () => ({ default: () => null }))

beforeEach(() => {
  vi.clearAllMocks()
  tasks.inputs.mockResolvedValue({ boardingUtxos: [], inputs: [{ value: 100_000 }], vtxos: [{ value: 100_000 }] })
})

const show = (screen: React.ReactNode, card?: ReturnType<typeof cardPayment>) => {
  const svcWallet = {
    deferPendingTxRecovery: async () => false,
    getVtxos: async () => [],
    getBoardingUtxos: async () => [],
    getAddress: async () => 'ark1self',
    getBoardingAddress: async () => 'bc1self',
    settle: vi.fn(async () => 'note-redeemed'),
  }
  const signerClient = {}
  const navigate = vi.fn()
  const reloadWallet = vi.fn(async () => {})
  const flow = {
    ...mockFlowContextValue,
    noteInfo: { note: new ArkNote(crypto.getRandomValues(new Uint8Array(32)), 1000).toString(), satoshis: 1000 },
    recvInfo: { ...mockFlowContextValue.recvInfo, pendingLnReceive: { id: 'rfq:invoice' } },
  }
  render(
    <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
      <ConfigContext.Provider value={mockConfigContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <LimitsContext.Provider value={mockLimitsContextValue}>
            <FlowContext.Provider value={flow as never}>
              <WalletContext.Provider
                value={
                  { ...mockWalletContextValue, ...card?.context, svcWallet, reloadWallet, vtxoManager: {} } as never
                }
              >
                <SwapsContext.Provider value={{ signerClient } as never}>{screen}</SwapsContext.Provider>
              </WalletContext.Provider>
            </FlowContext.Provider>
          </LimitsContext.Provider>
        </OperatorContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>,
  )
  return { svcWallet, signerClient, reloadWallet, navigate }
}

describe('pending payments', () => {
  it('offers the interrupted payment first on Home and refreshes the list on completion', async () => {
    const card = cardPayment()
    const run = vi.fn(async () => {
      await card.sign()
      tasks.listSignerTasks.mockResolvedValue([])
    })
    tasks.listSignerTasks.mockResolvedValue([
      { kind: 'interrupted-send', run, swaps: false },
      { kind: 'swaps', run: vi.fn(), swaps: true },
    ])
    const { svcWallet, signerClient } = show(<Home />, card)
    expect(await screen.findByText(/Other payments wait/)).toBeVisible()
    expect(tasks.listSignerTasks).toHaveBeenCalledWith(svcWallet, signerClient, false)
    const sign = () => fireEvent.click(screen.getAllByRole('button', { name: /Sign now/ })[0])
    sign()
    await card.cancel()
    expect(run).not.toHaveBeenCalled()
    sign()
    await card.approve()
    await waitFor(() => expect(screen.queryByText(/Other payments wait/)).toBeNull())
    expect(run).toHaveBeenCalledOnce()
  })

  it('shows the Lightning claim deadline and waits for explicit swap approval', async () => {
    const card = cardPayment()
    const run = vi.fn(async () => {
      await card.sign('swaps')
      tasks.findSwapWork.mockResolvedValue(undefined)
    })
    tasks.findSwapWork.mockResolvedValue({ deadline: 1800000000, run })
    const { svcWallet, signerClient } = show(
      <SwapRailStatus rail={{ claimError: 'This waits for your hardware wallet.' } as never} />,
      card,
    )
    expect(await screen.findByText(/Payment arrived/)).toBeVisible()
    expect(screen.getByText(/Do this before/)).toBeVisible()
    expect(screen.queryByText(/Claiming the Lightning payment failed/)).toBeNull()
    expect(tasks.findSwapWork).toHaveBeenCalledWith(svcWallet, signerClient, 'rfq:invoice')
    expect(card.device.log).toEqual([])
    const sign = () => fireEvent.click(screen.getByRole('button', { name: 'Sign now' }))
    sign()
    await card.cancel()
    expect(run).not.toHaveBeenCalled()
    sign()
    await card.approve()
    await waitFor(() => expect(screen.queryByText(/Payment arrived/)).toBeNull())
    expect(run).toHaveBeenCalledOnce()
  })

  it('leaves software wallets out of signer tasks', () => {
    show(
      <>
        <Home />
        <SwapRailStatus rail={{} as never} />
      </>,
    )
    expect(tasks.findSwapWork).not.toHaveBeenCalled()
    expect(tasks.listSignerTasks).not.toHaveBeenCalled()
  })
})

describe('renewal and notes', () => {
  it('never offers a time-sensitive batch swap to a phone', async () => {
    const card = cardPayment()
    show(<Vtxos />, card)
    await waitFor(() => expect(card.context.signerLink.getSnapshot().transport?.approval).toBe('job'))
    expect(tasks.inputs).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Renew' })).toBeNull()
  })

  it('allows a connected desktop reader to renew coins after cancellation', async () => {
    const card = cardPayment('session')
    tasks.settle.mockImplementation(() => card.sign())
    const { reloadWallet } = show(<Vtxos />, card)
    const renew = async () => fireEvent.click(await screen.findByRole('button', { name: 'Renew' }))
    await renew()
    await card.cancel()
    expect(tasks.settle).not.toHaveBeenCalled()
    await renew()
    await card.approve()
    await waitFor(() => expect(reloadWallet).toHaveBeenCalledOnce())
    expect(tasks.settle).toHaveBeenCalledOnce()
  })

  it('retains the software wallet renewal path', async () => {
    tasks.settle.mockResolvedValue('done')
    const { reloadWallet } = show(<Vtxos />)
    fireEvent.click(await screen.findByRole('button', { name: 'Renew' }))
    await waitFor(() => expect(reloadWallet).toHaveBeenCalledOnce())
  })

  it.each([false, true])('redeems a note without prompting for a wallet key (hardware %s)', async (hardware) => {
    const card = cardPayment()
    const { svcWallet, navigate } = show(<NotesRedeem />, hardware ? card : undefined)
    fireEvent.click(await screen.findByRole('button', { name: 'Redeem Note' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith(Pages.NotesSuccess))
    expect(svcWallet.settle).toHaveBeenCalledOnce()
    expect(card.device.log).toEqual([])
  })
})
