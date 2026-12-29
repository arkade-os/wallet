import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { generateSecretKey } from 'nostr-tools/pure'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SendDetails from '../../../screens/Wallet/Send/Details'
import { MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import { Currencies } from '../../../lib/types'
import { OperatorContext } from '../../../providers/operator'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext, type SendInfo } from '../../../providers/flow'
import { LimitsContext } from '../../../providers/limits'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { BackupContext } from '../../../providers/backup'
import * as contactLock from '../../../lib/contactLock'
import { readContacts, readRecents } from '../../../lib/contacts'
import { clearStorage, readAllTransactionActivityMetadata } from '../../../lib/storage'
import * as requests from '../../../lib/contactRequests'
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
  const contactSession = requests.createContactSession(generateSecretKey(), 'regtest')

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const renderArkSend = (
    reloadWallet: () => Promise<void>,
    send: () => Promise<string>,
    sendInfo: SendInfo = { arkAddress: 'tark1destination', satoshis: 1_000 },
    backupContacts = vi.fn(() => Promise.resolve()),
    inbox = contactSession,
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
                      contactSession: inbox,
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
  it('sends and refreshes the wallet without Web Locks for an ordinary send', async () => {
    vi.stubGlobal('navigator', {})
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
  const from = { address: ark, key: 'aa'.repeat(32) }
  const to = { address: fixtures.lib.address.ark[1].address, key: contactSession.pubkey }
  const payment = { id: 'ticket', amount: 1000, created: Math.floor(Date.now() / 1000), from, to, note: 'Ticket' }

  it.each([false, true])('discards late contact replies after reset, same wallet restored = %s', async (restore) => {
    localStorage.setItem('wallet', JSON.stringify({ pubkey: 'original' }))
    const request = vi.fn(
      async (_: string, options: LockOptions | (() => boolean), run?: LockGrantedCallback<unknown>) =>
        typeof options === 'function' ? options() : run!({ name: 'wallet.send', mode: 'exclusive' }),
    )
    vi.stubGlobal('navigator', { locks: { request } })
    const reload = vi.fn(async () => {})
    const pay = vi.spyOn(requests, 'payRequest').mockImplementationOnce(async () => {
      localStorage.clear()
      if (restore) localStorage.setItem('wallet', JSON.stringify({ pubkey: 'original' }))
      return 'late-payment'
    })
    renderArkSend(reload, vi.fn(), { arkAddress: ark, satoshis: 1000, contactRequest: payment })
    fireEvent.click(await screen.findByText('Tap to Sign'))
    await waitFor(() => expect(pay).toHaveBeenCalledOnce())
    await request.mock.results[0].value
    expect(await screen.findByText(/Check Activity in the original wallet/)).toBeVisible()
    expect(screen.queryByText('Tap to Sign')).not.toBeInTheDocument()
    expect(readAllTransactionActivityMetadata()).toEqual({})
    expect(readRecents()).toEqual([])
    expect(reload).not.toHaveBeenCalled()
  })

  it('shows an unavailable request without starting payment when Web Locks are missing', async () => {
    vi.stubGlobal('navigator', {})
    const pay = vi.spyOn(requests, 'payRequest')
    const send = vi.fn(async () => 'txid')
    renderArkSend(vi.fn(), send, { arkAddress: ark, satoshis: 1000, contactRequest: payment })

    fireEvent.click(await screen.findByText('Tap to Sign'))

    expect(await screen.findByText('Request unavailable or changed. Check your payment history.')).toBeVisible()
    expect(pay).not.toHaveBeenCalled()
    expect(requests.decision(payment)).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['shared', 'exclusive'])('keeps signing available when the %s payment lock is busy', async (mode) => {
    const request = vi.fn(async (_: string, _options: LockOptions, run: LockGrantedCallback<unknown>) => run(null))
    vi.stubGlobal('navigator', { locks: { request } })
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

  it.each(['shared', 'exclusive'])('holds the %s payment lock until the worker replies', async (mode) => {
    let held: LockMode | undefined
    const request = async (
      name: string,
      ...args: [LockGrantedCallback<unknown>] | [LockOptions, LockGrantedCallback<unknown>]
    ) => {
      if (args.length === 1) return args[0]({ name, mode: 'exclusive' })
      if (name === 'wallet.send') held = args[0].mode
      try {
        return await args[1]({ name, mode: args[0].mode ?? 'exclusive' })
      } finally {
        if (name === 'wallet.send') held = undefined
      }
    }
    vi.stubGlobal('navigator', { locks: { request } })
    let done!: (id: string) => void
    const pending = new Promise<string>((resolve) => {
      done = resolve
    })
    const send = vi.fn(() => pending)
    const pay = vi.spyOn(requests, 'payRequest').mockImplementationOnce(() => pending)
    const reload = vi.fn(async () => {})
    renderArkSend(reload, send, {
      arkAddress: ark,
      satoshis: 1000,
      contactRequest: mode === 'exclusive' ? payment : undefined,
    })
    fireEvent.click(await screen.findByText('Tap to Sign'))
    await waitFor(() => expect(mode === 'exclusive' ? pay : send).toHaveBeenCalledOnce())
    expect(mode === 'exclusive' ? send : pay).not.toHaveBeenCalled()
    expect(held).toBe(mode)
    done('txid')
    await waitFor(() => expect(held).toBeUndefined())
    expect(reload).toHaveBeenCalledOnce()
  })

  it('stops before sending or saving a payee if setup spans a reset of the same wallet', async () => {
    localStorage.clear()
    vi.stubGlobal('navigator', {})
    const owner = JSON.stringify({ pubkey: 'original' })
    localStorage.setItem('wallet', owner)
    const track = contactLock.trackContactPayment
    vi.spyOn(contactLock, 'trackContactPayment').mockImplementationOnce(async () => {
      const current = await track()
      await clearStorage()
      localStorage.setItem('wallet', owner)
      return current
    })
    const send = vi.fn(async () => 'txid')
    const backup = vi.fn(async () => {})
    renderArkSend(
      vi.fn(),
      send,
      { arkAddress: ark, satoshis: 1000, saveAsContact: { address: ark, name: 'Alice' } },
      backup,
    )

    fireEvent.click(await screen.findByText('Tap to Sign'))

    expect(await screen.findByText(/Check Activity in the original wallet/)).toBeVisible()
    expect(send).not.toHaveBeenCalled()
    expect(backup).not.toHaveBeenCalled()
    expect(readContacts()).toEqual([])
    expect(readRecents()).toEqual([])
    expect(readAllTransactionActivityMetadata()).toEqual({})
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
    vi.stubGlobal('navigator', {})
    const backupContacts = await sendWithTick({ address: ark, name: 'Alice' })
    expect(readAllTransactionActivityMetadata()['sent-txid']).toMatchObject({ destination: ark })
    expect(readContacts()).toMatchObject([{ address: ark, name: 'Alice', sendCount: 1 }])
    expect(backupContacts).toHaveBeenCalledTimes(1)
  })

  it('saves no contact for a tick left from another payee', async () => {
    const backupContacts = await sendWithTick({ address: 'alice@pay.example', name: 'Alice' })
    expect(readContacts()).toEqual([])
    expect(backupContacts).not.toHaveBeenCalled()
  })

  const payWithContact = async (beforeWrite: () => void, inbox = contactSession) => {
    localStorage.clear()
    const owner = JSON.stringify({ pubkey: 'original' })
    localStorage.setItem('wallet', owner)
    const request = async (
      name: string,
      ...args: [LockGrantedCallback<unknown>] | [LockOptions, LockGrantedCallback<unknown>]
    ) => {
      if (name === 'wallet.contacts' && send.mock.calls.length) beforeWrite()
      return args.length === 1 ? args[0]({ name, mode: 'exclusive' }) : args[1]({ name, mode: 'shared' })
    }
    vi.stubGlobal('navigator', { locks: { request } })
    const replace = vi.spyOn(mockNavigationContextValue, 'replace')
    const reload = vi.fn(async () => {})
    const send = vi.fn(async () => 'sent-once')
    const backup = vi.fn(() => Promise.resolve())
    renderArkSend(
      reload,
      send,
      { arkAddress: ark, satoshis: 1000, saveAsContact: { address: ark, name: 'Alice' } },
      backup,
      inbox,
    )
    fireEvent.click(await screen.findByText('Tap to Sign'))
    await waitFor(() => expect(replace).toHaveBeenCalledWith(Pages.SendDetails, Pages.Wallet))
    expect(readAllTransactionActivityMetadata()['sent-once']).toMatchObject({ destination: ark })
    expect(screen.queryByText('Tap to Sign')).not.toBeInTheDocument()
    expect(screen.queryByTestId('header-back-btn')).not.toBeInTheDocument()
    return { backup, send, reload, owner, replace }
  }

  it.each(['retry', 'reset', 'continue'])('isolates a failed contact save from the paid send: %s', async (action) => {
    let blocked = true
    const { backup, send, reload, owner, replace } = await payWithContact(() => {
      if (blocked) throw new Error('Revision database unavailable')
    })
    expect(await screen.findByText(/Your payment was submitted/)).toBeVisible()
    expect(readContacts()).toEqual([])
    expect(backup).not.toHaveBeenCalled()
    blocked = false
    if (action === 'reset') {
      localStorage.clear()
      localStorage.setItem('wallet', owner)
    }
    fireEvent.click(screen.getByText(action === 'continue' ? 'Continue' : 'Retry saving contact'))
    if (action === 'reset') {
      expect(await screen.findByText(/Check Activity in the original wallet/)).toBeVisible()
      expect(screen.queryByText('Retry saving contact')).not.toBeInTheDocument()
    } else {
      await waitFor(() => expect(replace).toHaveBeenCalledWith(Pages.SendSuccess, Pages.Wallet))
    }
    expect(readContacts()).toMatchObject(action === 'retry' ? [{ address: ark, name: 'Alice' }] : [])
    expect(backup).toHaveBeenCalledTimes(action === 'retry' ? 1 : 0)
    expect(reload).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledOnce()
  })

  it.each([false, true])('cancels the queued contact save on wallet lock, retry = %s', async (retry) => {
    const inbox = requests.createContactSession(generateSecretKey(), 'regtest')
    let writes = 0
    const { send, backup } = await payWithContact(() => {
      if (retry && ++writes === 1) throw new Error('Revision database unavailable')
      inbox.close()
    }, inbox)
    if (retry) fireEvent.click(await screen.findByText('Retry saving contact'))
    expect(await screen.findByText(/Check Activity in the original wallet/)).toBeVisible()
    expect(readContacts()).toEqual([])
    expect(readRecents()).toEqual([])
    expect(backup).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledOnce()
  })

  it('saves Activity when contact tracking failed but storage recovers before the reply', async () => {
    localStorage.clear()
    const blocked = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError')
    })
    const send = vi.fn(async () => {
      blocked.mockRestore()
      return 'paid'
    })
    renderArkSend(
      vi.fn(async () => {}),
      send,
      { arkAddress: ark, satoshis: 1000, saveAsContact: { address: ark, name: 'Alice' } },
    )
    fireEvent.click(await screen.findByText('Tap to Sign'))
    expect(await screen.findByText(/Add the payee in Contacts/)).toBeVisible()
    expect(readAllTransactionActivityMetadata().paid).toMatchObject({ destination: ark })
    expect(send).toHaveBeenCalledOnce()
    expect(readContacts()).toEqual([])
  })

  it.each(['before', 'after'])('keeps the send final when storage fills %s dispatch', async (when) => {
    localStorage.clear()
    let full = when === 'before'
    const set = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (full) throw new DOMException('Storage full', 'QuotaExceededError')
      set.call(this, key, value)
    })
    const send = vi.fn(async () => {
      full = true
      return 'sent-once'
    })
    const backup = vi.fn(() => Promise.resolve())
    const reload = vi.fn(() => Promise.resolve())
    renderArkSend(
      reload,
      send,
      { arkAddress: ark, satoshis: 1000, saveAsContact: { address: ark, name: 'Alice' } },
      backup,
    )
    fireEvent.click(await screen.findByText('Tap to Sign'))
    expect(await screen.findByText(/Your payment was submitted/)).toBeVisible()
    expect(reload).toHaveBeenCalledOnce()
    expect(screen.queryByText('Tap to Sign')).not.toBeInTheDocument()
    expect(readAllTransactionActivityMetadata()).toEqual({})
    expect(readContacts()).toEqual([])
    expect(readRecents()).toEqual([])
    expect(backup).not.toHaveBeenCalled()
    if (when === 'before') {
      expect(screen.getByText(/Add the payee in Contacts/)).toBeVisible()
      expect(screen.queryByText('Retry saving contact')).not.toBeInTheDocument()
    } else {
      full = false
      fireEvent.click(screen.getByText('Retry saving contact'))
      await waitFor(() => expect(backup).toHaveBeenCalledOnce())
      expect(readContacts()).toMatchObject([{ address: ark, name: 'Alice' }])
    }
    expect(send).toHaveBeenCalledOnce()
  })
})
