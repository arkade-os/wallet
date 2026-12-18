import { useState } from 'react'
import userEvent from '@testing-library/user-event'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import Transaction from '../../../screens/Wallet/Transaction'
import { FlowContext } from '../../../providers/flow'
import { LimitsContext } from '../../../providers/limits'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockIssuanceTxInfo,
  mockLimitsContextValue,
  mockNavigationContextValue,
  mockTxInfo,
  mockWalletContextValue,
  mockBackupContextValue,
} from '../mocks'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import { NavigationContext } from '../../../providers/navigation'
import { BackupContext } from '../../../providers/backup'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { Currencies } from '../../../lib/types'
import { AssetsContext } from '../../../providers/assets'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { ReceiverClaimsContext } from '../../../providers/receiverClaims'
import type { TaxiActivity } from '../../../lib/taxiActivity'
import { TaxiActivityStore } from '@arkade-taxi/client/wallet'
import { truncatedAssetId } from '../../../lib/assets'
import { prettyLongText } from '../../../lib/format'
import { SwapsContext } from '../../../providers/swaps'
import type { WalletAssetSwap as AssetSwap } from '../../../lib/swapRepository'
import { readContacts, saveContact } from '../../../lib/contacts'

vi.mock('../../../components/SheetModal', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children?: React.ReactNode }) =>
    isOpen ? <div data-testid='sheet-modal'>{children}</div> : null,
}))

const pendingSwapTx = {
  ...mockTxInfo,
  amount: 0,
  boardingTxid: '',
  assetSwap: {
    fromAmount: BigInt(10_000),
    fromAssetId: 'btc',
    fromDecimals: 0,
    fromTicker: 'sats',
    toAmount: BigInt(500),
    toAssetId: 'asset-beta',
    toDecimals: 2,
    toTicker: 'BET',
    status: 'pending' as const,
    fundingTxid: 'funding-txid',
  },
  preconfirmed: true,
  redeemTxid: 'funding-txid',
  roundTxid: '',
  settled: false,
  type: 'swap',
}

const pendingSwap: AssetSwap = {
  id: 'funding-txid',
  fromAsset: 'btc',
  toAsset: 'asset-beta',
  fromAmount: '10000',
  toAmount: '500',
  swapAddress: 'tark1q...',
  swapPkScript: `5120${'ab'.repeat(32)}`,
  offerHex: '0100',
  fundingTxid: 'funding-txid',
  status: 'pending',
  createdAt: 1,
}

function CancellationHarness({
  cancel,
  reconciled = false,
}: {
  cancel: (id: string) => Promise<void>
  reconciled?: boolean
}) {
  const [swaps, setSwaps] = useState([pendingSwap])
  const cancelledSwap = { ...pendingSwap, status: 'cancelled' as const, spentTxid: 'cancel-txid' }
  const cancelSwap = async (id: string) => {
    await cancel(id)
    setSwaps([cancelledSwap])
  }

  return (
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <ConfigContext.Provider value={mockConfigContextValue}>
        <FiatContext.Provider value={mockFiatContextValue}>
          <BackupContext.Provider value={mockBackupContextValue}>
            <OperatorContext.Provider value={mockOperatorContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: pendingSwapTx }}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [pendingSwapTx] } as any}>
                  <SwapsContext.Provider value={{ swaps: reconciled ? [cancelledSwap] : swaps, cancelSwap } as any}>
                    <LimitsContext.Provider value={mockLimitsContextValue}>
                      <Transaction />
                    </LimitsContext.Provider>
                  </SwapsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </OperatorContext.Provider>
          </BackupContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>
  )
}

const recoverableSwap: AssetSwap = { ...pendingSwap, status: 'recoverable' }

function RecoveryHarness({ recover }: { recover: (id: string) => Promise<boolean> }) {
  const [swaps, setSwaps] = useState([recoverableSwap])
  const recoverSwap = async (id: string) => {
    const recovered = await recover(id)
    // what the driver's re-scan writes for a deposit that went home
    if (recovered) setSwaps([{ ...recoverableSwap, status: 'cancelled', spentTxid: 'recovery-round' }])
    return recovered
  }

  return (
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <ConfigContext.Provider value={mockConfigContextValue}>
        <FiatContext.Provider value={mockFiatContextValue}>
          <BackupContext.Provider value={mockBackupContextValue}>
            <OperatorContext.Provider value={mockOperatorContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: pendingSwapTx }}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [pendingSwapTx] } as any}>
                  <SwapsContext.Provider value={{ swaps, cancelSwap: vi.fn(), recoverSwap } as any}>
                    <LimitsContext.Provider value={mockLimitsContextValue}>
                      <Transaction />
                    </LimitsContext.Provider>
                  </SwapsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </OperatorContext.Provider>
          </BackupContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>
    </NavigationContext.Provider>
  )
}

/** A rejection as it arrives from the driving tab: a plain Error, `name` and `reason` copied. */
const crossed = (name: string, message: string, reason?: string) =>
  Object.assign(new Error(message), { name }, reason === undefined ? {} : { reason })

const confirmRecover = async () => {
  await userEvent.click(screen.getByRole('button', { name: 'Recover funds' }))
  await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Recover funds' }))
}

describe('Transaction screen — recoverable swap', () => {
  it('offers recovery instead of cancel, and leaves the branch once the deposit is home', async () => {
    let finish: (recovered: boolean) => void = () => {}
    const recover = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        }),
    )
    render(<RecoveryHarness recover={recover} />)

    expect(screen.getByText(/deposit expired before the swap was filled/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel swap' })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Recover funds' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Recover swap funds?' })).toBeInTheDocument()
    expect(within(dialog).getByText(/together with any other expired coins/)).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Recover funds' }))
    expect(recover).toHaveBeenCalledWith('funding-txid')
    expect(screen.getByRole('button', { name: 'Recovering…' })).toBeDisabled()

    await act(async () => finish(true))

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Recover funds|Recovering|Retry recovery/ })).not.toBeInTheDocument(),
    )
    expect(screen.queryByText(/deposit expired/)).not.toBeInTheDocument()
    expect(screen.getByTestId('Status')).toHaveTextContent('Cancelled')
  })

  it('says so when the round left this deposit out, and offers a retry', async () => {
    render(<RecoveryHarness recover={vi.fn().mockResolvedValue(false)} />)

    await confirmRecover()

    expect(await screen.findByText(/did not include this deposit yet/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry recovery' })).toBeInTheDocument()
  })

  it.each([
    ['nothing-swept', /nothing left to recover/],
    ['unknown-swap', /nothing left to recover/],
    ['no-recovery-support', /cannot run a recovery round/],
    ['readonly', /cannot run a recovery round/],
  ])('maps a %s refusal from the driving tab to its copy', async (reason, copy) => {
    const recover = vi.fn().mockRejectedValue(crossed('SwapDriveRefusedError', 'refused', reason))
    render(<RecoveryHarness recover={recover} />)

    await confirmRecover()

    expect(await screen.findByText(copy)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry recovery' })).toBeInTheDocument()
  })

  it('reads a driver that acked but did not answer as still running, not failed', async () => {
    render(<RecoveryHarness recover={vi.fn().mockRejectedValue(crossed('DriverTimedOut', 'late'))} />)

    await confirmRecover()

    expect(await screen.findByText(/Recovery is still running/)).toBeInTheDocument()
  })

  it('shows the round’s own error verbatim', async () => {
    render(<RecoveryHarness recover={vi.fn().mockRejectedValue(new Error('No recoverable VTXOs found'))} />)

    await confirmRecover()

    expect(await screen.findByText('No recoverable VTXOs found')).toBeInTheDocument()
  })
})

describe('Transaction screen', () => {
  it('confirms a pending swap cancellation and stays on the updated receipt', async () => {
    let finishCancel: () => void = () => {}
    const cancel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishCancel = resolve
        }),
    )
    render(<CancellationHarness cancel={cancel} />)

    await userEvent.click(screen.getByRole('button', { name: 'Cancel swap' }))
    const dialog = screen.getByRole('alertdialog')
    expect(within(dialog).getByRole('heading', { name: 'Cancel swap?' })).toBeInTheDocument()
    expect(within(dialog).getByText(/return its locked funds to your wallet/)).toBeInTheDocument()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel swap' }))
    expect(cancel).toHaveBeenCalledWith('funding-txid')
    expect(screen.getByRole('button', { name: 'Cancelling…' })).toBeDisabled()

    await act(async () => finishCancel())

    await waitFor(() => expect(screen.queryByRole('button', { name: /cancel swap/i })).not.toBeInTheDocument())
    expect(screen.getByRole('heading', { name: 'Swap' })).toBeInTheDocument()
    expect(screen.getByTestId('Status')).toHaveTextContent('Cancelled')
    expect(screen.getByTestId('Cancelled')).toHaveTextContent('cancel-txid')
  })

  it('surfaces a failed cancellation and offers a retry', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('Cancellation unavailable'))
    render(<CancellationHarness cancel={cancel} />)

    await userEvent.click(screen.getByRole('button', { name: 'Cancel swap' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel swap' }))

    expect(await screen.findByText('Cancellation unavailable')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry cancel' })).toBeInTheDocument()
  })

  it('clears a cancellation error when reconciliation reaches a terminal state', async () => {
    const cancel = vi.fn().mockRejectedValue(new Error('Cancellation status unknown'))
    const view = render(<CancellationHarness cancel={cancel} />)

    await userEvent.click(screen.getByRole('button', { name: 'Cancel swap' }))
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel swap' }))
    expect(await screen.findByText('Cancellation status unknown')).toBeInTheDocument()

    view.rerender(<CancellationHarness cancel={cancel} reconciled />)

    expect(screen.queryByText('Cancellation status unknown')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /cancel swap/i })).not.toBeInTheDocument()
    expect(screen.getByTestId('Status')).toHaveTextContent('Cancelled')
  })

  it('labels an issuance with the exact action and hides the direction row', async () => {
    const localFlowContextValue = { ...mockFlowContextValue, txInfo: mockIssuanceTxInfo }
    const localWalletContextValue = { ...mockWalletContextValue, txs: [mockIssuanceTxInfo] }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={localFlowContextValue}>
            <WalletContext.Provider
              value={{ ...localWalletContextValue, isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID }}
            >
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Amount issued')).toBeInTheDocument()
    expect(screen.queryByText('Direction')).not.toBeInTheDocument()
    expect(screen.getByTestId('Total')).toHaveTextContent('10,000')
  })

  it('saves a sent destination locally and reports a backup failure', async () => {
    const address = 'alice@pay.example'
    const backupContacts = vi.fn().mockRejectedValue(new Error('Relay unavailable'))
    const sentTx = {
      ...mockTxInfo,
      boardingTxid: '',
      destination: address,
      redeemTxid: 'send-destination',
      type: 'sent' as const,
    }

    render(
      <BackupContext.Provider value={{ ...mockBackupContextValue, backupContacts }}>
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <OperatorContext.Provider value={mockOperatorContextValue}>
            <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: sentTx }}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [sentTx] } as any}>
                <LimitsContext.Provider value={mockLimitsContextValue}>
                  <Transaction />
                </LimitsContext.Provider>
              </WalletContext.Provider>
            </FlowContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>
      </BackupContext.Provider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save as contact' }))
    fireEvent.change(screen.getByLabelText('Name (optional)'), { target: { value: 'Alice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save contact' }))

    expect(readContacts()).toMatchObject([{ address, name: 'Alice' }])
    expect(screen.queryByRole('button', { name: 'Save as contact' })).not.toBeInTheDocument()
    expect(screen.getByText('Alice')).toBeInTheDocument()
    expect(screen.queryByTestId('sheet-modal')).not.toBeInTheDocument()
    expect(backupContacts).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ address })]))
    await waitFor(() => expect(console.error).toHaveBeenCalledWith('failed to backup contacts: Relay unavailable'))
  })

  it('badges a destination that is already a saved contact', () => {
    const address = 'bob@pay.example'
    saveContact(address, 'Bob')
    const sentTx = {
      ...mockTxInfo,
      boardingTxid: '',
      destination: address,
      redeemTxid: 'send-contact',
      type: 'sent' as const,
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: sentTx }}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [sentTx] } as any}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Bob')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save as contact' })).not.toBeInTheDocument()
  })

  it('keeps the save-contact sheet mounted while typing a name', async () => {
    const user = userEvent.setup()
    const sentTx = {
      ...mockTxInfo,
      boardingTxid: '',
      destination: 'carol@pay.example',
      redeemTxid: 'send-typing',
      type: 'sent' as const,
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: sentTx }}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [sentTx] } as any}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save as contact' }))
    const input = screen.getByLabelText('Name (optional)')
    await user.type(input, 'Carol')

    expect(screen.getByLabelText('Name (optional)')).toBe(input)
    expect(input).toHaveValue('Carol')
    expect(document.activeElement).toBe(input)
    expect(screen.getByTestId('sheet-modal')).toBeInTheDocument()
  })

  it('labels a unilateral exit and links it to the block explorer, not to Arkade', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null)
    const exitTxInfo = {
      amount: 5_000,
      boardingTxid: '',
      createdAt: 1_700_090_000,
      explorable: 'exit-txid',
      networkFee: 0,
      preconfirmed: false,
      redeemTxid: 'exit-txid',
      roundTxid: '',
      settled: true,
      type: 'exit',
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: exitTxInfo }}>
                <WalletContext.Provider
                  value={
                    {
                      ...mockWalletContextValue,
                      txs: [exitTxInfo],
                      wallet: { ...mockWalletContextValue.wallet, network: 'regtest' },
                    } as any
                  }
                >
                  <LimitsContext.Provider value={mockLimitsContextValue}>
                    <Transaction />
                  </LimitsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Amount exited')).toBeInTheDocument()
    // no Ark fee: the exit's real cost went to miners across the exit branch
    expect(screen.getByTestId('Network fees')).toHaveTextContent('0')
    // an exit is settled, so the receipt must not offer to settle it again
    expect(screen.queryByText('Settle transaction')).not.toBeInTheDocument()

    const row = document.getElementById('Transaction ID') as HTMLElement
    await userEvent.click(row.querySelector('.table-row__external') as HTMLElement)

    // the exit tx is on the chain — the vmempool explorer (:7080) never saw it
    expect(open).toHaveBeenCalledWith('http://localhost:3000/tx/exit-txid', '_blank', 'noreferrer')
    open.mockRestore()
  })

  it('labels a burn with the exact action and hides the direction row', async () => {
    const mockBurnTxInfo = {
      ...mockIssuanceTxInfo,
      assets: [
        { assetId: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd', amount: BigInt(-5_000) },
      ],
    }
    const localFlowContextValue = { ...mockFlowContextValue, txInfo: mockBurnTxInfo }
    const localWalletContextValue = { ...mockWalletContextValue, txs: [mockBurnTxInfo] }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={localFlowContextValue}>
            <WalletContext.Provider
              value={{ ...localWalletContextValue, isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID }}
            >
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Amount burned')).toBeInTheDocument()
    expect(screen.queryByText('Direction')).not.toBeInTheDocument()
  })

  it('labels a Taxi asset send as sent to its receiver, not burned', () => {
    const assetId = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd'
    const taxi = {
      network: 'regtest',
      taxiUrl: 'http://localhost:3001',
      transferId: 'paid',
      role: 'sender',
      state: 'locked',
      mode: 'recycle',
      assetId,
      units: '5000',
      lockupTxid: 'lockup',
      createdAt: 1700000000,
      updatedAt: 1700000000,
    } satisfies TaxiActivity
    const txInfo = {
      ...mockIssuanceTxInfo,
      assets: [{ assetId, amount: BigInt(-5_000) }],
      destination: 'tark1taxireceiver',
      taxi,
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [txInfo] }}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Amount sent')).toBeInTheDocument()
    expect(screen.queryByText('Amount burned')).not.toBeInTheDocument()
    expect(screen.getByText('Destination')).toBeInTheDocument()
  })

  it('labels a persisted reissue with the exact action', () => {
    const txInfo = { ...mockIssuanceTxInfo, assetAction: 'reissued' as const }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [txInfo] }}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Amount reissued')).toBeInTheDocument()
  })

  it('renders a swap as an asset-pair receipt without send-only fields', () => {
    const swapTxInfo = {
      ...mockTxInfo,
      amount: 0,
      boardingTxid: '',
      assetSwap: {
        fromAmount: BigInt(12_345),
        fromAssetId: 'asset-alpha',
        fromDecimals: 2,
        fromTicker: 'ALP',
        toAmount: BigInt(67_890),
        toAssetId: 'asset-beta',
        toDecimals: 3,
        toTicker: 'BET',
        fiatAmount: 100,
        feeBps: 30,
        status: 'completed' as const,
        fundingTxid: 'funding-txid',
        fillTxid: 'fill-txid',
      },
      roundTxid: 'fill-txid',
      settled: true,
      type: 'swap',
    }
    const localFlowContextValue = { ...mockFlowContextValue, txInfo: swapTxInfo }
    const localWalletContextValue = { ...mockWalletContextValue, txs: [swapTxInfo] }
    const localConfigContextValue = {
      ...mockConfigContextValue,
      config: { ...mockConfigContextValue.config, currency: Currencies.USD },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={localConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <OperatorContext.Provider value={mockOperatorContextValue}>
              <FlowContext.Provider value={localFlowContextValue}>
                <WalletContext.Provider
                  value={{
                    ...localWalletContextValue,
                    isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID,
                  }}
                >
                  <LimitsContext.Provider value={mockLimitsContextValue}>
                    <Transaction />
                  </LimitsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </OperatorContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByRole('heading', { name: 'Swap' })).toBeInTheDocument()
    expect(screen.getByText('ALP to BET')).toBeInTheDocument()
    expect(screen.getByText('$100.00')).toBeInTheDocument()
    expect(screen.getByTestId('Swap from')).toHaveTextContent('123.45 ALP')
    expect(screen.getByTestId('Swap to')).toHaveTextContent('68.094 BET')
    expect(screen.getByTestId('Status')).toHaveTextContent('Completed')
    expect(screen.queryByTestId('Type')).not.toBeInTheDocument()
    expect(screen.getByTestId('Funded')).toHaveTextContent('funding-txid')
    expect(screen.getByTestId('Completed')).toHaveTextContent('fill-txid')
    expect(screen.getByTestId('From asset ID (unverified)')).toHaveTextContent('asset-alpha')
    expect(screen.getByTestId('To asset ID (unverified)')).toHaveTextContent('asset-beta')
    expect(screen.queryByTestId('Transaction ID')).not.toBeInTheDocument()
    expect(screen.queryByText('Direction')).not.toBeInTheDocument()
    expect(screen.queryByText('Amount')).not.toBeInTheDocument()
    // the rate is pre-fee like the live composer's Rate row — the gross
    // 68.094 BET over 123.45 ALP, not the net 67.89-derived 0.5499
    expect(screen.getByTestId('Price rate')).toHaveTextContent('1 ALP = 0.55159174')
    expect(screen.getByTestId('Network fees')).toHaveTextContent('$0.00')
    // the fee is shown in the receive asset (like the live composer), not a
    // bare percentage — 67.89 BET received net of a 0.30% fee is a 0.204 BET fee
    expect(screen.getByTestId('Swap fees')).toHaveTextContent('0.204 BET')
    expect(screen.getByTestId('Total received')).toHaveTextContent('67.89 BET')
  })

  it('shows a zero swap fee and reconciles it with the total received', () => {
    const swapTxInfo = {
      ...mockTxInfo,
      amount: 0,
      boardingTxid: '',
      assetSwap: {
        fromAmount: BigInt(12_345),
        fromAssetId: 'asset-alpha',
        fromDecimals: 2,
        fromTicker: 'ALP',
        toAmount: BigInt(67_890),
        toAssetId: 'asset-beta',
        toDecimals: 3,
        toTicker: 'BET',
        feeBps: 0,
        status: 'completed' as const,
      },
      roundTxid: 'fill-txid',
      settled: true,
      type: 'swap',
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: swapTxInfo }}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [swapTxInfo] }}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByTestId('Swap to')).toHaveTextContent('67.89 BET')
    expect(screen.getByTestId('Swap fees')).toHaveTextContent('0 BET')
    expect(screen.getByTestId('Total received')).toHaveTextContent('67.89 BET')
  })

  it('keeps the Swap to row for restored swaps without a backfilled fee rate', () => {
    // a restore scan with an unreachable market card leaves feeBps undefined:
    // the gross/fee reconciliation is impossible, but the receipt must still
    // show what was received rather than dropping the Swap to row
    const swapTxInfo = {
      ...mockTxInfo,
      amount: 0,
      boardingTxid: '',
      assetSwap: {
        fromAmount: BigInt(12_345),
        fromAssetId: 'asset-alpha',
        fromDecimals: 2,
        fromTicker: 'ALP',
        toAmount: BigInt(67_890),
        toAssetId: 'asset-beta',
        toDecimals: 3,
        toTicker: 'BET',
        status: 'completed' as const,
      },
      roundTxid: 'fill-txid',
      settled: true,
      type: 'swap',
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: swapTxInfo }}>
            <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [swapTxInfo] }}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByTestId('Swap to')).toHaveTextContent('67.89 BET')
    expect(screen.getByTestId('Total received')).toHaveTextContent('67.89 BET')
    expect(screen.queryByTestId('Swap fees')).not.toBeInTheDocument()
  })

  it('masks swap asset amounts when balances are hidden', () => {
    const swapTxInfo = {
      ...mockTxInfo,
      amount: 0,
      boardingTxid: '',
      assetSwap: {
        fromAmount: BigInt(12_345),
        fromAssetId: 'asset-alpha',
        fromDecimals: 2,
        fromTicker: 'ALP',
        toAmount: BigInt(67_890),
        toAssetId: 'asset-beta',
        toDecimals: 3,
        toTicker: 'BET',
        fiatAmount: 100,
        feeBps: 30,
        status: 'completed' as const,
      },
      roundTxid: 'fill-txid',
      settled: true,
      type: 'swap',
    }
    const localConfigContextValue = {
      ...mockConfigContextValue,
      config: { ...mockConfigContextValue.config, currency: Currencies.USD, showBalance: false },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={localConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <OperatorContext.Provider value={mockOperatorContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo: swapTxInfo }}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [swapTxInfo] }}>
                  <LimitsContext.Provider value={mockLimitsContextValue}>
                    <Transaction />
                  </LimitsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </OperatorContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByTestId('Swap from')).toHaveTextContent('········ ALP')
    expect(screen.getByTestId('Swap to')).toHaveTextContent('········ BET')
    expect(screen.getByTestId('Swap fees')).toHaveTextContent('········ BET')
    expect(screen.getByTestId('Total received')).toHaveTextContent('········ BET')
    expect(screen.queryByText('123.45 ALP')).not.toBeInTheDocument()
    expect(screen.queryByText('67.89 BET')).not.toBeInTheDocument()
    expect(screen.queryByText('0.204 BET')).not.toBeInTheDocument()
  })

  it('uses the persisted wallet-facing tickers in swap details', () => {
    const txInfo = {
      ...mockTxInfo,
      type: 'swap',
      assetSwap: {
        fromTicker: 'USD',
        toTicker: 'BRL',
        status: 'completed' as const,
      },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <OperatorContext.Provider value={mockOperatorContextValue}>
          <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
            <WalletContext.Provider value={mockWalletContextValue}>
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </WalletContext.Provider>
          </FlowContext.Provider>
        </OperatorContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('USD to BRL')).toBeInTheDocument()
    expect(screen.queryByText(/USDT|DEPIX/)).not.toBeInTheDocument()
  })

  it.each([
    {
      assetAmount: BigInt(10_000),
      assetLabel: '100.00 USD',
      direction: 'Received',
      type: 'received',
    },
    {
      assetAmount: BigInt(-10_000),
      assetLabel: '100.00 USD',
      direction: 'Sent',
      type: 'sent',
    },
  ])(
    'values a $direction USD transaction from its absolute account amount instead of its bitcoin dust amount',
    ({ assetAmount, assetLabel, direction, type }) => {
      const assetId = MUTINYNET_USDT_ASSET_ID
      const txInfo = {
        ...mockTxInfo,
        amount: 330,
        assets: [{ assetId, amount: assetAmount }],
        boardingTxid: '',
        destination: type === 'sent' ? 'tark1destination' : undefined,
        type,
      }
      const walletContextValue = {
        ...mockWalletContextValue,
        txs: [txInfo],
        assetMetadataCache: new Map([
          [
            assetId,
            {
              metadata: {
                decimals: 2,
                name: 'Tether USD',
                ticker: 'USDT',
              },
            },
          ],
        ]),
      }
      const fiatContextValue = {
        ...mockFiatContextValue,
        fromFiatAmount: (amount: number) => amount * 100,
        toFiat: (satoshis?: number) => (satoshis ?? 0) / 100,
        toFiatAmount: (satoshis: number) => satoshis / 100,
      }

      render(
        <ConfigContext.Provider
          value={{
            ...mockConfigContextValue,
            config: { ...mockConfigContextValue.config, currency: Currencies.USD },
          }}
        >
          <FiatContext.Provider value={fiatContextValue}>
            <NavigationContext.Provider value={mockNavigationContextValue}>
              <OperatorContext.Provider
                value={
                  {
                    ...mockOperatorContextValue,
                    operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
                  } as any
                }
              >
                <AssetsContext.Provider value={{ isRegistered: (id) => id === MUTINYNET_USDT_ASSET_ID }}>
                  <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
                    <WalletContext.Provider
                      value={
                        {
                          ...walletContextValue,
                          isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID,
                        } as any
                      }
                    >
                      <LimitsContext.Provider value={mockLimitsContextValue}>
                        <Transaction />
                      </LimitsContext.Provider>
                    </WalletContext.Provider>
                  </FlowContext.Provider>
                </AssetsContext.Provider>
              </OperatorContext.Provider>
            </NavigationContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>,
      )

      expect(screen.getByText(`Amount ${direction.toLowerCase()}`)).toBeInTheDocument()
      expect(screen.getByTestId('primary-amount')).toHaveTextContent('$100.00')
      expect(screen.getByTestId('Asset amount')).toHaveTextContent(assetLabel)
      expect(screen.getByTestId('Value')).toHaveTextContent('$100.00')
      expect(screen.getByTestId('Total')).toHaveTextContent(assetLabel)
      expect(screen.getByTestId('Asset ID')).toHaveTextContent(/^f121ac9b765.*cb9791a0000$/)
      expect(screen.queryByTestId('Direction')).not.toBeInTheDocument()
      expect(screen.queryByTestId('Type')).not.toBeInTheDocument()
      expect(screen.queryByTestId('When')).not.toBeInTheDocument()
      if (type === 'sent') {
        expect(screen.getByTestId('Destination')).toHaveTextContent('tark1destination')
      } else {
        expect(screen.queryByTestId('Destination')).not.toBeInTheDocument()
      }
      expect(screen.queryByText('Tether USD')).not.toBeInTheDocument()
    },
  )

  it('shows the gross sent amount with the persisted network fee on its own row', () => {
    // the headline is the full debit (fee included) — the e2e suite pins the
    // same convention — while the fee row surfaces the persisted networkFee
    const txInfo = {
      ...mockTxInfo,
      amount: 10_000,
      boardingTxid: '',
      redeemTxid: 'send-txid',
      networkFee: 500,
      settled: true,
      type: 'sent',
    }

    render(
      <ConfigContext.Provider value={{ ...mockConfigContextValue, useFiat: false }}>
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <OperatorContext.Provider value={mockOperatorContextValue}>
            <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [txInfo] }}>
                <LimitsContext.Provider value={mockLimitsContextValue}>
                  <Transaction />
                </LimitsContext.Provider>
              </WalletContext.Provider>
            </FlowContext.Provider>
          </OperatorContext.Provider>
        </NavigationContext.Provider>
      </ConfigContext.Provider>,
    )

    expect(screen.getByTestId('Asset amount')).toHaveTextContent('0.00010000 BTC')
    expect(screen.getByTestId('Network fees')).toHaveTextContent('0.00000500 BTC')
  })

  it('shows each raw total and asset ID when a mixed asset cannot be valued as an account', () => {
    const txInfo = {
      ...mockTxInfo,
      amount: 330,
      assets: [
        { assetId: 'usdt-asset', amount: BigInt(10_000) },
        { assetId: 'unknown-asset', amount: BigInt(50) },
      ],
      type: 'received',
    }
    const walletContextValue = {
      ...mockWalletContextValue,
      txs: [txInfo],
      assetMetadataCache: new Map([
        [
          'usdt-asset',
          {
            metadata: {
              decimals: 2,
              name: 'Tether USD',
              ticker: 'USDT',
            },
          },
        ],
      ]),
    }
    const fiatContextValue = {
      ...mockFiatContextValue,
      fromFiatAmount: (amount: number) => amount * 100,
      toFiat: (satoshis?: number) => (satoshis ?? 0) / 100,
    }

    render(
      <ConfigContext.Provider value={mockConfigContextValue}>
        <FiatContext.Provider value={fiatContextValue}>
          <NavigationContext.Provider value={mockNavigationContextValue}>
            <OperatorContext.Provider value={mockOperatorContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
                <WalletContext.Provider
                  value={
                    { ...walletContextValue, isVerifiedAsset: (id: string) => id === MUTINYNET_USDT_ASSET_ID } as any
                  }
                >
                  <LimitsContext.Provider value={mockLimitsContextValue}>
                    <Transaction />
                  </LimitsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </OperatorContext.Provider>
          </NavigationContext.Provider>
        </FiatContext.Provider>
      </ConfigContext.Provider>,
    )

    // The carrier dust must not read as a price, but each actual asset amount
    // remains visible and independently identified.
    expect(screen.queryByTestId('Amount')).not.toBeInTheDocument()
    expect(screen.getByTestId('Total (USDT)')).toHaveTextContent('100 USDT')
    expect(screen.getByTestId('Total (unknown-…)')).toHaveTextContent('50 unknown-…')
    expect(screen.getByTestId('Asset ID (USDT, unverified)')).toHaveTextContent('usdt-asset')
    expect(screen.getByTestId('Asset ID (unknown-…, unverified)')).toHaveTextContent('unknown-asset')
    expect(screen.queryByText('€100.00')).not.toBeInTheDocument()
  })
})

it.each([
  {
    verified: false,
    showBalance: true,
    currency: 'asset',
    expected: `0.1 ${truncatedAssetId(MUTINYNET_USDT_ASSET_ID)}`,
  },
  {
    verified: false,
    showBalance: false,
    currency: 'asset',
    expected: `········ ${truncatedAssetId(MUTINYNET_USDT_ASSET_ID)}`,
  },
  { verified: true, showBalance: true, currency: 'asset', expected: '0.1 USD' },
  { verified: true, showBalance: false, currency: 'asset', expected: '········ USD' },
  { verified: false, showBalance: true, currency: 'sats', expected: '1,000 sats' },
  { verified: false, showBalance: false, currency: 'sats', expected: '········ sats' },
] as const)(
  'displays the Taxi $currency fare with verified=$verified and showBalance=$showBalance',
  ({ verified, showBalance, currency, expected }) => {
    const taxi = {
      network: 'regtest',
      taxiUrl: 'http://localhost:3001',
      transferId: 'receipt',
      role: 'receiver',
      state: 'claimed',
      mode: 'recycle',
      assetId: MUTINYNET_USDT_ASSET_ID,
      units: '10000',
      fare: { currency, units: '1000' },
      createdAt: 1700000000,
      updatedAt: 1700000000,
    } satisfies TaxiActivity
    const txInfo = { ...mockTxInfo, taxi, type: 'received', settled: true }
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider
          value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, showBalance } }}
        >
          <OperatorContext.Provider value={mockOperatorContextValue}>
            <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
              <WalletContext.Provider
                value={{
                  ...mockWalletContextValue,
                  txs: [txInfo],
                  isVerifiedAsset: () => verified,
                  assetMetadataCache: new Map([
                    [
                      MUTINYNET_USDT_ASSET_ID,
                      {
                        assetId: MUTINYNET_USDT_ASSET_ID,
                        cachedAt: 0,
                        supply: 10000n,
                        metadata: { ticker: 'USD', decimals: 4 },
                      },
                    ],
                  ]),
                }}
              >
                <LimitsContext.Provider value={mockLimitsContextValue}>
                  <Transaction />
                </LimitsContext.Provider>
              </WalletContext.Provider>
            </FlowContext.Provider>
          </OperatorContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )
    const fare = screen.getByTestId('Taxi service fee')
    expect(fare).toHaveTextContent(prettyLongText(expected))
    expect(fare.closest('[aria-label]')).toHaveAttribute('aria-label', expect.stringContaining(expected))
  },
)

it('offers a verified receiver delivery claim without offering swap cancellation', async () => {
  const taxi = {
    network: 'regtest',
    taxiUrl: 'http://localhost:3001',
    transferId: 'ready',
    role: 'receiver',
    state: 'locked',
    mode: 'recycle',
    units: '1000',
    createdAt: 1700000000,
    updatedAt: 1700000000,
  } satisfies TaxiActivity
  const txInfo = {
    ...mockTxInfo,
    taxi,
    type: 'received',
    redeemTxid: '',
    boardingTxid: '',
    roundTxid: '',
    settled: true,
  }
  const openClaim = vi.fn()
  render(
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
          <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [txInfo] }}>
            <ReceiverClaimsContext.Provider
              value={{
                remember: vi.fn(),
                claimable: new Set(['http://localhost:3001 ready']),
                openClaim,
                held: new Map(),
                collect: vi.fn(),
              }}
            >
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </ReceiverClaimsContext.Provider>
          </WalletContext.Provider>
        </FlowContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>,
  )
  await userEvent.click(await screen.findByText('Claim'))
  expect(openClaim).toHaveBeenCalledWith('http://localhost:3001 ready')
  expect(screen.queryByText('Cancel swap')).not.toBeInTheDocument()
  expect(screen.getByText('This delivery is waiting for you. Claim it to add it to your balance.')).toBeInTheDocument()
})

it.each([
  ['a fare', '10', true, 'Collecting it costs 10 sats.', true],
  ['no fare', '0', true, undefined, false],
  [
    'a fare but no coin to carry it',
    '10',
    false,
    'To collect it, your wallet needs a coin of at least 500 sats.',
    false,
  ],
] as const)('offers to collect a held send with %s only on a tap', async (_, fareSats, coin, note, action) => {
  const taxi = {
    network: 'regtest',
    taxiUrl: 'http://localhost:3001',
    transferId: 'held',
    role: 'sender',
    state: 'recovered',
    mode: 'recycle',
    units: '100',
    lockupTxid: 'aa'.repeat(32),
    createdAt: 1700000000,
    updatedAt: 1700000000,
  } satisfies TaxiActivity
  const txInfo = { ...mockTxInfo, taxi, type: 'sent', redeemTxid: '', boardingTxid: '', roundTxid: '', settled: true }
  const entry = {
    transferId: 'held',
    owner: 'sender',
    ownerKey: '07'.repeat(32),
    state: 'held',
    owedSats: '100',
    fareSats,
    neededSats: '500',
    collectable: true,
    expiresAt: 2_000_000_000,
    updatedAt: 1,
  } as const
  const collect = vi.fn()
  render(
    <NavigationContext.Provider value={mockNavigationContextValue}>
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
          <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [txInfo] }}>
            <ReceiverClaimsContext.Provider
              value={{
                remember: vi.fn(),
                claimable: new Set(),
                openClaim: vi.fn(),
                held: new Map([
                  ['http://localhost:3001 held', { url: 'http://localhost:3001', entry, busy: false, coin }],
                ]),
                collect,
              }}
            >
              <LimitsContext.Provider value={mockLimitsContextValue}>
                <Transaction />
              </LimitsContext.Provider>
            </ReceiverClaimsContext.Provider>
          </WalletContext.Provider>
        </FlowContext.Provider>
      </OperatorContext.Provider>
    </NavigationContext.Provider>,
  )
  expect(
    await screen.findByText("It wasn't claimed in time. The Taxi holds it for you until it's collected."),
  ).toBeVisible()
  if (note) expect(screen.getByText(note)).toBeInTheDocument()
  if (!action) {
    expect(screen.queryByText('Collect')).not.toBeInTheDocument()
    return
  }
  expect(collect).not.toHaveBeenCalled()
  await userEvent.click(screen.getByText('Collect'))
  expect(collect).toHaveBeenCalledWith('http://localhost:3001 held', entry)
})

it.each([
  ['recycle', '2100000000000001', 'sats', '7', undefined, undefined, '7 sats'],
  ['purchase', '18446744073709551615', 'sats', '7', undefined, undefined, '7 sats'],
  ['recycle', '331', 'sats', '2100000000000001', 'Borrowed 331 sats', undefined, undefined],
  ['purchase', '331', 'sats', '18446744073709551615', undefined, '331 sats', undefined],
  [
    'recycle',
    '2100000000000000',
    'sats',
    '2100000000000000',
    'Borrowed 2,100,000,000,000,000 sats',
    undefined,
    '2,100,000,000,000,000 sats',
  ],
  [
    'purchase',
    '2100000000000000',
    'asset',
    '18446744073709551615',
    undefined,
    '2,100,000,000,000,000 sats',
    `18446744073709551615 ${truncatedAssetId(MUTINYNET_USDT_ASSET_ID)}`,
  ],
] as const)(
  'renders a stored %s receipt with carrier=%s and %s fare=%s',
  (mode, carrierSats, currency, units, loan, purchase, fare) => {
    const record = {
      network: 'regtest',
      taxiUrl: 'http://localhost:3001',
      transferId: 'receipt-bounds',
      role: 'receiver',
      state: mode === 'recycle' ? 'recycled' : 'purchased',
      mode,
      assetId: MUTINYNET_USDT_ASSET_ID,
      units: '10000',
      carrierSats,
      fare: { currency, units },
      createdAt: 1700000000,
      updatedAt: 1700000000,
    } satisfies TaxiActivity
    let stored: string | null = null
    const store = new TaxiActivityStore({
      storage: {
        getItem: () => stored,
        setItem: (_key, value) => {
          stored = value
        },
        removeItem: () => {
          stored = null
        },
      },
    })
    store.record(record)
    expect(store.read('regtest')).toEqual([record])
    const before = stored
    const [taxi] = store.read('regtest')
    const txInfo = { ...mockTxInfo, taxi, type: 'received', settled: true }
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <OperatorContext.Provider value={mockOperatorContextValue}>
            <FlowContext.Provider value={{ ...mockFlowContextValue, txInfo }}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [txInfo] }}>
                <LimitsContext.Provider value={mockLimitsContextValue}>
                  <Transaction />
                </LimitsContext.Provider>
              </WalletContext.Provider>
            </FlowContext.Provider>
          </OperatorContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )
    for (const [label, expected] of [
      ['Carrier sats', loan],
      ['Carrier sats purchased', purchase],
      ['Taxi service fee', fare],
    ] as const) {
      if (expected === undefined) expect(screen.queryByTestId(label)).not.toBeInTheDocument()
      else expect(screen.getByTestId(label)).toHaveTextContent(prettyLongText(expected))
    }
    expect(screen.getByTestId('Delivery')).toHaveTextContent('Claimed')
    expect(stored).toBe(before)
    expect(store.read('regtest')).toEqual([record])
  },
)
