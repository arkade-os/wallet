import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { handleNativeBack } from '../../lib/nativeBack'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readPendingAssetMint, savePendingAssetMint, type PendingAssetMint } from '../../lib/assetMintRecovery'
import AppAssetMint from '../../screens/Apps/Assets/Mint'
import { WalletContext } from '../../providers/wallet'
import { FlowContext } from '../../providers/flow'
import { ConfigContext } from '../../providers/config'
import { mockWalletContextValue, mockFlowContextValue, mockConfigContextValue } from './mocks'
import { cardPayment } from './signerPayment'

const pending: PendingAssetMint = {
  walletAddress: 'wallet',
  server: 'server',
  amount: '10',
  metadata: { name: 'Token' },
  controlAmount: '1',
  controlMetadata: { name: 'ctrl-Token' },
  stage: 'control-ready',
  control: { assetId: 'control-id', arkTxId: 'control-tx' },
}

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('navigator', {
    language: 'en',
    locks: {
      request: async (_name: string, _options: object, callback: (lock: object) => Promise<unknown>) => callback({}),
    },
  })
})

afterEach(() => vi.unstubAllGlobals())

describe('asset mint recovery screen', () => {
  it('keeps the form after cancellation and signs both issuances under one approval', async () => {
    const card = cardPayment()
    const issue = vi.fn(async ({ controlAssetId }: { controlAssetId?: string }) => {
      await card.sign()
      return controlAssetId ? { assetId: 'token', arkTxId: 'token-tx' } : pending.control
    })
    const svcWallet = {
      getAddress: async () => 'wallet',
      getSpendableVtxos: async () => [{ assets: [{ assetId: 'control-id', amount: 1n }] }],
      assetManager: { issue },
    }
    const setAssetInfo = vi.fn()
    render(
      <ConfigContext.Provider value={mockConfigContextValue}>
        <FlowContext.Provider value={{ ...mockFlowContextValue, setAssetInfo }}>
          <WalletContext.Provider value={{ ...mockWalletContextValue, ...card.context, svcWallet: svcWallet as never }}>
            <AppAssetMint />
          </WalletContext.Provider>
        </FlowContext.Provider>
      </ConfigContext.Provider>,
    )
    for (const [field, value] of [
      ['name', 'Token'],
      ['ticker', 'TK'],
      ['amount', '10'],
    ]) {
      fireEvent.change(screen.getByTestId('asset-' + field), { target: { value } })
    }
    fireEvent.click(screen.getByText('New'))
    const mint = () => fireEvent.click(screen.getByRole('button', { name: 'Mint' }))
    mint()
    await card.cancel()
    expect(issue).not.toHaveBeenCalled()
    expect(screen.getByTestId('asset-name')).toHaveValue('Token')
    expect(screen.getByTestId('asset-ticker')).toHaveValue('TK')
    expect(screen.getByTestId('asset-amount')).toHaveValue('10')
    mint()
    await card.approve()
    await waitFor(() => expect(setAssetInfo).toHaveBeenCalledWith(expect.objectContaining({ assetId: 'token' })))
    expect(issue).toHaveBeenCalledTimes(2)
    expect(readPendingAssetMint()).toBeNull()
  })

  it('shows the saved control asset and a resume action after reload', () => {
    savePendingAssetMint(pending)
    render(<AppAssetMint />)
    expect(screen.getByText('control-id')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Resume mint' })).toBeInTheDocument()
    expect(screen.queryByTestId('asset-name')).not.toBeInTheDocument()
  })

  it('does not offer retry for an uncertain issuance and requires confirmation to discard', async () => {
    savePendingAssetMint({ ...pending, stage: 'issuing-asset' })
    render(<AppAssetMint />)
    expect(screen.queryByRole('button', { name: 'Resume mint' })).not.toBeInTheDocument()
    const discard = screen.getByRole('button', { name: 'Discard recovery record' })
    fireEvent.click(discard)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(readPendingAssetMint()).not.toBeNull()
    fireEvent.click(discard)
    const dialog = within(await screen.findByRole('alertdialog'))
    fireEvent.click(dialog.getByRole('button', { name: 'Discard recovery record' }))
    expect(await screen.findByTestId('asset-name')).toBeInTheDocument()
    expect(readPendingAssetMint()).toBeNull()
  })

  it('cancels the confirmation on native Back without discarding the recovery record', async () => {
    vi.stubGlobal('__ARKADE_NATIVE__', { version: 1 })
    savePendingAssetMint(pending)
    render(<AppAssetMint />)
    fireEvent.click(screen.getByRole('button', { name: 'Discard recovery record' }))
    await screen.findByRole('alertdialog')
    act(() => {
      expect(handleNativeBack()).toBe(true)
    })
    expect(await screen.findByRole('button', { name: 'Resume mint' })).toBeInTheDocument()
    expect(readPendingAssetMint()).toEqual(pending)
  })

  it('fails closed when the recovery record is corrupt', () => {
    localStorage.setItem('pendingAssetMint', '{')
    render(<AppAssetMint />)
    expect(screen.queryByRole('button', { name: 'Resume mint' })).not.toBeInTheDocument()
    expect(screen.queryByTestId('asset-name')).not.toBeInTheDocument()
    expect(screen.getByText(/result of an issuance is unknown/i)).toBeInTheDocument()
  })
})
