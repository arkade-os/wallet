import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SendDetails from '../../../screens/Wallet/Send/Details'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { Currencies } from '../../../lib/types'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext, type SendInfo } from '../../../providers/flow'
import { LimitsContext } from '../../../providers/limits'
import { NavigationContext } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { BackupContext } from '../../../providers/backup'
import { readContacts } from '../../../lib/contacts'
import fixtures from '../../fixtures.json'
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

const metadata = { decimals: 2, name: 'Tether USD', ticker: 'USDT' }

describe('Send details amount hierarchy', () => {
  const renderSendDetails = (sendInfo: SendInfo) =>
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider
            value={{
              ...mockFiatContextValue,
              fromFiatAmount: (amount, currency) => (currency === Currencies.USD ? amount * 1_000 : 0),
              toFiatAmount: (satoshis, currency) =>
                currency === Currencies.EUR ? satoshis * 0.000875 : currency === Currencies.USD ? satoshis / 1_000 : 0,
            }}
          >
            <OperatorContext.Provider
              value={{
                ...mockOperatorContextValue,
                operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
              }}
            >
              <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo }}>
                <WalletContext.Provider
                  value={{
                    ...mockWalletContextValue,
                    assetMetadataCache: new Map([
                      [
                        MUTINYNET_USDT_ASSET_ID,
                        {
                          assetId: MUTINYNET_USDT_ASSET_ID,
                          cachedAt: 0,
                          metadata,
                          supply: BigInt(1_000),
                        },
                      ],
                    ]),
                    isVerifiedAsset: (assetId) => assetId === MUTINYNET_USDT_ASSET_ID,
                    svcWallet: mockSvcWallet as any,
                  }}
                >
                  <LimitsContext.Provider value={mockLimitsContextValue}>
                    <SendDetails />
                  </LimitsContext.Provider>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </OperatorContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

  it('shows the configured currency first and the USD account amount second', async () => {
    renderSendDetails({
      account: {
        amount: BigInt(200),
        assetId: MUTINYNET_USDT_ASSET_ID,
        balance: BigInt(1_000),
        decimals: 2,
        source: { assetId: MUTINYNET_USDT_ASSET_ID, balance: BigInt(1_000), decimals: 2 },
        ticker: 'USD',
      },
      arkAddress: 'tark1destination',
      assets: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(200) }],
      satoshis: 0,
    })

    await waitFor(() => expect(screen.getByTestId('primary-amount')).toHaveTextContent('€1.75'))
    expect(screen.getByTestId('Asset amount')).toHaveTextContent('2.00 USD')
    expect(screen.getByTestId('Value')).toHaveTextContent('€1.75')
    expect(screen.queryByText(/USDT/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('Total')).not.toBeInTheDocument()
  })
})

describe('Send details refresh', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const renderArkSend = (
    reloadWallet: () => Promise<void>,
    send: () => Promise<string>,
    sendInfo: SendInfo = { arkAddress: 'tark1destination', satoshis: 1_000 },
    backupContacts = vi.fn(() => Promise.resolve()),
  ) =>
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <OperatorContext.Provider value={mockOperatorContextValue}>
              <BackupContext.Provider value={{ backupContacts } as any}>
                <FlowContext.Provider value={{ ...mockFlowContextValue, sendInfo }}>
                  <WalletContext.Provider
                    value={{
                      ...mockWalletContextValue,
                      balance: 10_000,
                      reloadWallet,
                      svcWallet: { ...mockSvcWallet, send } as any,
                    }}
                  >
                    <LimitsContext.Provider value={mockLimitsContextValue}>
                      <SendDetails />
                    </LimitsContext.Provider>
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </BackupContext.Provider>
            </OperatorContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

  // The worker only broadcasts VTXO_UPDATE off the indexer subscription, which
  // can arrive late or never for a transaction this wallet submitted itself —
  // leaving the balance and the history a payment behind (#LN-send-stale).
  it('refreshes the wallet once the send returns a txid', async () => {
    const reloadWallet = vi.fn(() => Promise.resolve())
    const send = vi.fn(() => Promise.resolve('sent-txid'))

    renderArkSend(reloadWallet, send)

    fireEvent.click(await screen.findByText('Tap to Sign'))

    await waitFor(() => expect(send).toHaveBeenCalled())
    await waitFor(() => expect(reloadWallet).toHaveBeenCalled())
  })

  it('does not refresh when the send fails', async () => {
    const reloadWallet = vi.fn(() => Promise.resolve())
    const send = vi.fn(() => Promise.reject(new Error('boom')))

    renderArkSend(reloadWallet, send)

    fireEvent.click(await screen.findByText('Tap to Sign'))

    await waitFor(() => expect(send).toHaveBeenCalled())
    expect(reloadWallet).not.toHaveBeenCalled()
  })

  const ark = fixtures.lib.address.ark[0].address
  it.each(['shared', 'exclusive'])('keeps signing available when the %s payment lock is busy', async (mode) => {
    const request = vi.fn(async (_: string, _options: LockOptions, run: LockGrantedCallback<unknown>) => run(null))
    vi.stubGlobal('navigator', { locks: { request } })
    const peer = { address: ark, key: 'aa'.repeat(32) }
    const payment = { id: 'ticket', amount: 1000, created: 1, from: peer, to: peer, note: 'Ticket' }
    const send = vi.fn(async () => 'txid')
    renderArkSend(
      vi.fn(async () => {}),
      send,
      { arkAddress: ark, satoshis: 1000, contactRequest: mode === 'exclusive' ? payment : undefined },
    )
    fireEvent.click(await screen.findByText('Tap to Sign'))
    expect(request).toHaveBeenCalledWith('wallet.send', { mode, ifAvailable: true }, expect.any(Function))
    expect(await screen.findByText('Another payment is in progress. Try again when it finishes.')).toBeVisible()
    expect(screen.getByText('Tap to Sign')).toBeEnabled()
    expect(send).not.toHaveBeenCalled()
  })

  it('holds the shared lock until the worker replies to an ordinary send', async () => {
    let held = false
    const request = async (_: string, _options: LockOptions, run: LockGrantedCallback<unknown>) => {
      held = true
      try {
        await run({ name: 'wallet.send', mode: 'shared' })
      } finally {
        held = false
      }
    }
    vi.stubGlobal('navigator', { locks: { request } })
    let done!: (id: string) => void
    const pending = new Promise<string>((resolve) => {
      done = resolve
    })
    const send = vi.fn(() => pending)
    renderArkSend(
      vi.fn(async () => {}),
      send,
    )
    fireEvent.click(await screen.findByText('Tap to Sign'))
    await waitFor(() => expect(send).toHaveBeenCalledOnce())
    expect(held).toBe(true)
    done('txid')
    await waitFor(() => expect(held).toBe(false))
  })

  const sendWithTick = async (saveAsContact: SendInfo['saveAsContact']) => {
    localStorage.clear()
    const reloadWallet = vi.fn(() => Promise.resolve())
    const backupContacts = vi.fn(() => Promise.resolve())
    const send = vi.fn(() => Promise.resolve('sent-txid'))
    renderArkSend(reloadWallet, send, { arkAddress: ark, satoshis: 1_000, saveAsContact }, backupContacts)
    fireEvent.click(await screen.findByText('Tap to Sign'))
    await waitFor(() => expect(reloadWallet).toHaveBeenCalled())
    return backupContacts
  }

  it('saves the ticked payee under its name and backs the contacts up', async () => {
    const backupContacts = await sendWithTick({ address: ark, name: 'Alice' })
    expect(readContacts()).toMatchObject([{ address: ark, name: 'Alice', sendCount: 1 }])
    expect(backupContacts).toHaveBeenCalledTimes(1)
  })

  it('saves no contact for a tick left from another payee', async () => {
    const backupContacts = await sendWithTick({ address: 'alice@pay.example', name: 'Alice' })
    expect(readContacts()).toEqual([])
    expect(backupContacts).not.toHaveBeenCalled()
  })
})
