import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TransactionsList from '../../components/TransactionsList'
import { ConfigContext } from '../../providers/config'
import { FiatContext } from '../../providers/fiat'
import { FlowContext } from '../../providers/flow'
import { NavigationContext, Pages } from '../../providers/navigation'
import { WalletContext } from '../../providers/wallet'
import { OperatorContext } from '../../providers/operator'
import { AssetsContext } from '../../providers/assets'
import { Currencies, Tx, Unit } from '../../lib/types'
import { MUTINYNET_DEPIX_ASSET_ID, MUTINYNET_USDT_ASSET_ID } from '../../lib/accountAssets'
import {
  mockOperatorContextValue,
  mockConfigContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockWalletContextValue,
} from '../screens/mocks'
import { OptionsContext } from '../../providers/options'
import { saveContact } from '../../lib/contacts'

describe('TransactionsList', () => {
  beforeEach(() => localStorage.clear())

  it('labels a saved contact without turning the row into a contact link', () => {
    const address = 'alice@pay.example'
    saveContact(address, 'Alice')
    const tx = {
      amount: 500,
      boardingTxid: '',
      createdAt: 1_700_000_100,
      destination: address,
      lnurl: { address },
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'lnurl-send',
      roundTxid: '',
      settled: true,
      type: 'sent',
    } satisfies Tx
    const setOption = vi.fn()
    const setTxInfo = vi.fn()
    const navigate = vi.fn()
    render(
      <OptionsContext.Provider value={{ setOption } as any}>
        <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider value={{ ...mockFlowContextValue, setTxInfo }}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [tx] } as any}>
                  <TransactionsList mode='static' />
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </NavigationContext.Provider>
      </OptionsContext.Provider>,
    )
    expect(screen.getByText('Sent to Alice')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Alice' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Sent to Alice'))
    expect(setTxInfo).toHaveBeenCalledWith(tx)
    expect(navigate).toHaveBeenCalledWith(Pages.Transaction)
  })

  it('labels a Taxi asset send as sent, not burned', () => {
    const assetId = MUTINYNET_USDT_ASSET_ID
    const tx = {
      amount: 0,
      assets: [{ assetId, amount: -5_000n }],
      boardingTxid: '',
      createdAt: 1_700_000_100,
      destination: 'tark1taxireceiver',
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'lockup',
      roundTxid: '',
      settled: true,
      taxi: {
        network: 'regtest',
        taxiUrl: 'http://localhost:3001',
        transferId: 'paid',
        role: 'sender',
        state: 'locked',
        mode: 'recycle',
        assetId,
        units: '5000',
        lockupTxid: 'lockup',
        createdAt: 1_700_000_100,
        updatedAt: 1_700_000_100,
      },
      type: 'sent',
    } satisfies Tx
    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [tx] } as any}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )
    expect(screen.getByText('Sent')).toBeInTheDocument()
    expect(screen.queryByText('Burn')).not.toBeInTheDocument()
  })

  it.each([
    ['sender', 'Sent', /^Awaiting claim · Taxi · /],
    ['receiver', 'Received', /^Claimable · Taxi · /],
  ] as const)(
    'reads a %s row the history has not seen yet as %s, its Taxi state beside the date',
    (role, kind, meta) => {
      const tx = {
        amount: 0,
        boardingTxid: '',
        createdAt: 1_700_000_100,
        explorable: undefined,
        preconfirmed: false,
        redeemTxid: '',
        roundTxid: '',
        settled: false,
        taxi: {
          network: 'regtest',
          taxiUrl: 'http://localhost:3001',
          transferId: 'unseen',
          role,
          state: 'locked',
          mode: 'recycle',
          units: '5000',
          createdAt: 1_700_000_100,
          updatedAt: 1_700_000_100,
        },
        type: role === 'sender' ? 'sent' : 'received',
      } satisfies Tx
      const { container } = render(
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider value={mockFlowContextValue}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [tx] } as any}>
                  <TransactionsList mode='static' />
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </NavigationContext.Provider>,
      )
      expect(container.querySelector('.activity-row__kind')).toHaveTextContent(kind)
      expect(container.querySelector('.activity-row__meta')?.textContent).toMatch(meta)
    },
  )

  it('filters the list by transaction type', () => {
    const swapTx = { ...mockWalletContextValue.txs[0], roundTxid: 'swap-tx', type: 'swap' }
    const sentTx = { ...mockWalletContextValue.txs[0], roundTxid: 'sent-tx', type: 'sent' }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [swapTx, sentTx] } as any}>
                <TransactionsList mode='static' typeFilter='swap' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText(/Swap/)).toBeInTheDocument()
    expect(screen.queryByText('Sent')).not.toBeInTheDocument()
  })

  it('shows the address an LNURL receive arrived at, and who a send paid', () => {
    const receivedTx: Tx = {
      amount: 1_000,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'lnurl-receive',
      roundTxid: '',
      settled: true,
      type: 'received',
      lnurl: { address: 'alice@lnurl.example', rail: 'lightning' },
    }
    const sentTx: Tx = {
      amount: 500,
      boardingTxid: '',
      createdAt: 1_700_000_100,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'lnurl-send',
      roundTxid: '',
      settled: true,
      type: 'sent',
      lnurl: { address: 'bob@pay.example', rail: 'lnurl-arkade' },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [receivedTx, sentTx] } as any}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Received at alice@lnurl.example')).toBeInTheDocument()
    expect(screen.getByText('Sent to bob@pay.example')).toBeInTheDocument()
  })

  it('reads a nameless LNURL receive by its rail', () => {
    const tx: Tx = {
      amount: 1_000,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'lnurl-receive',
      roundTxid: '',
      settled: true,
      type: 'received',
      lnurl: { rail: 'arkade' },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [tx] } as any}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Received via arkade')).toBeInTheDocument()
  })

  it('still reads a plain, unlabelled transfer as Sent or Received', () => {
    const receivedTx: Tx = {
      amount: 1_000,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'plain-receive',
      roundTxid: '',
      settled: true,
      type: 'received',
    }
    const sentTx: Tx = {
      amount: 500,
      boardingTxid: '',
      createdAt: 1_700_000_100,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'plain-send',
      roundTxid: '',
      settled: true,
      type: 'sent',
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [receivedTx, sentTx] } as any}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Received')).toBeInTheDocument()
    expect(screen.getByText('Sent')).toBeInTheDocument()
  })

  it('formats designated account activity with the underlying asset decimals', () => {
    const tx: Tx = {
      amount: 330,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: '',
      roundTxid: 'depix-send',
      settled: true,
      type: 'sent',
      assets: [{ assetId: MUTINYNET_DEPIX_ASSET_ID, amount: BigInt(-200_000_000_000) }],
    }

    render(
      <OperatorContext.Provider
        value={
          {
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
          } as any
        }
      >
        <AssetsContext.Provider value={{ isRegistered: () => true } as any}>
          <NavigationContext.Provider value={mockNavigationContextValue}>
            <ConfigContext.Provider value={mockConfigContextValue}>
              <FiatContext.Provider value={mockFiatContextValue}>
                <FlowContext.Provider value={mockFlowContextValue}>
                  <WalletContext.Provider
                    value={
                      {
                        ...mockWalletContextValue,
                        isVerifiedAsset: () => true,
                        txs: [tx],
                        assetMetadataCache: new Map([
                          [
                            MUTINYNET_DEPIX_ASSET_ID,
                            { metadata: { decimals: 8, name: 'Decentralized Pix', ticker: 'DEPIX' } },
                          ],
                        ]),
                      } as any
                    }
                  >
                    <TransactionsList mode='static' />
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </NavigationContext.Provider>
        </AssetsContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByText('- €2,000.00')).toBeInTheDocument()
    expect(screen.getByText('- 2,000.00 BRL')).toBeInTheDocument()
    expect(screen.queryByText('-2,000,000,000.00 BRL')).not.toBeInTheDocument()
  })

  it('reads a unilateral exit as an exit, not as a payment to someone', () => {
    const tx: Tx = {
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
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <AssetsContext.Provider value={{ isRegistered: () => true } as any}>
          <NavigationContext.Provider value={mockNavigationContextValue}>
            <ConfigContext.Provider
              value={
                { ...mockConfigContextValue, config: { ...mockConfigContextValue.config, unit: Unit.SATS } } as any
              }
            >
              <FiatContext.Provider value={mockFiatContextValue}>
                <FlowContext.Provider value={mockFlowContextValue}>
                  <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [tx] } as any}>
                    <TransactionsList mode='static' />
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </NavigationContext.Provider>
        </AssetsContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByText('Exited')).toBeInTheDocument()
    expect(screen.queryByText('Sent')).not.toBeInTheDocument()
    // debited like a send, and at face value: the exit paid no Ark fee
    expect(screen.getByText(/^-\s*5,000/)).toBeInTheDocument()
  })

  it('shows the bitcoin amount alongside the fiat value on plain BTC rows', () => {
    const tx: Tx = {
      amount: 1600,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: 'btc-receive',
      roundTxid: '',
      settled: true,
      type: 'received',
    }

    render(
      <OperatorContext.Provider value={mockOperatorContextValue}>
        <AssetsContext.Provider value={{ isRegistered: () => true } as any}>
          <NavigationContext.Provider value={mockNavigationContextValue}>
            <ConfigContext.Provider
              value={
                {
                  ...mockConfigContextValue,
                  config: { ...mockConfigContextValue.config, unit: Unit.SATS },
                } as any
              }
            >
              <FiatContext.Provider value={mockFiatContextValue}>
                <FlowContext.Provider value={mockFlowContextValue}>
                  <WalletContext.Provider value={{ ...mockWalletContextValue, txs: [tx] } as any}>
                    <TransactionsList mode='static' />
                  </WalletContext.Provider>
                </FlowContext.Provider>
              </FiatContext.Provider>
            </ConfigContext.Provider>
          </NavigationContext.Provider>
        </AssetsContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByText('+ €1,600.00')).toBeInTheDocument()
    expect(screen.getByText('+ 1,600 sats')).toBeInTheDocument()
  })

  it('shows one configured-unit amount for an arbitrary swap pair', () => {
    const swapTx: Tx = {
      amount: 0,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      assetSwap: {
        fiatAmount: 100,
        fromAmount: BigInt(12_345),
        fromAssetId: 'asset-alpha',
        fromDecimals: 2,
        fromTicker: 'ALP',
        status: 'completed',
        toAmount: BigInt(67_890),
        toAssetId: 'asset-beta',
        toDecimals: 3,
        toTicker: 'BET',
      },
      redeemTxid: '',
      roundTxid: 'fill-txid',
      settled: true,
      type: 'swap',
    }
    const localConfigContextValue = {
      ...mockConfigContextValue,
      config: { ...mockConfigContextValue.config, currency: Currencies.USD },
    }

    const { container } = render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={localConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, isVerifiedAsset: () => true, txs: [swapTx] }}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('Swap')).toBeInTheDocument()
    expect(screen.getByText(/ALP to BET/)).toBeInTheDocument()
    expect(screen.getByText('$100.00')).toBeInTheDocument()
    expect(screen.queryByText(/123.45 ALP/)).not.toBeInTheDocument()
    expect(screen.queryByText(/67.89 BET/)).not.toBeInTheDocument()
    expect(container.querySelectorAll('.swap-route-icon__fallback')).toHaveLength(2)
  })

  it('shows the real Bitcoin logo for a BTC swap leg, even though its ticker is the display unit', () => {
    const swapTx: Tx = {
      amount: 0,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      assetSwap: {
        fromAmount: BigInt(10_000),
        fromAssetId: 'btc',
        fromDecimals: 0,
        // the persisted ticker is the wallet's bitcoin display unit, not 'BTC'
        fromTicker: 'sats',
        status: 'completed',
        toAmount: BigInt(500),
        toAssetId: 'asset-beta',
        toDecimals: 2,
        toTicker: 'BET',
      },
      redeemTxid: '',
      roundTxid: 'fill-txid',
      settled: true,
      type: 'swap',
    }

    const { container } = render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider
          value={{ ...mockConfigContextValue, config: { ...mockConfigContextValue.config, unit: Unit.BIP177 } }}
        >
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, isVerifiedAsset: () => true, txs: [swapTx] }}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText(/BTC to BET/)).toBeInTheDocument()
    expect(container.querySelector('circle[fill="var(--orange-500)"]')).toBeInTheDocument()
    expect(container.querySelectorAll('.swap-route-icon__fallback')).toHaveLength(1)
  })

  it('values a restored swap from its BTC leg instead of showing the status', () => {
    const swapTx: Tx = {
      amount: 0,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      // a restored swap has no quote snapshot, so no fiatAmount
      assetSwap: {
        fromAssetId: 'btc',
        fromTicker: 'BTC',
        fromDecimals: 8,
        fromAmount: BigInt(10_000),
        toAssetId: MUTINYNET_DEPIX_ASSET_ID,
        toTicker: 'BRL',
        toDecimals: 2,
        toAmount: BigInt(500),
        status: 'completed',
      },
      redeemTxid: '',
      roundTxid: 'restored-fill-txid',
      settled: true,
      type: 'swap',
    }
    const localConfigContextValue = {
      ...mockConfigContextValue,
      config: { ...mockConfigContextValue.config, currency: Currencies.USD },
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={localConfigContextValue}>
          <FiatContext.Provider value={mockFiatContextValue}>
            <FlowContext.Provider value={mockFlowContextValue}>
              <WalletContext.Provider value={{ ...mockWalletContextValue, isVerifiedAsset: () => true, txs: [swapTx] }}>
                <TransactionsList mode='static' />
              </WalletContext.Provider>
            </FlowContext.Provider>
          </FiatContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    expect(screen.getByText('$10,000.00')).toBeInTheDocument()
    expect(screen.queryByText('Completed')).not.toBeInTheDocument()
  })

  it('hides the data-carrier value when any asset lacks account pricing', () => {
    const tx: Tx = {
      amount: 330,
      boardingTxid: '',
      createdAt: 1_700_000_000,
      explorable: undefined,
      preconfirmed: false,
      redeemTxid: '',
      roundTxid: 'mixed-asset-transaction',
      settled: true,
      type: 'received',
      assets: [
        { assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(10_000) },
        { assetId: 'unknown-asset', amount: BigInt(50) },
      ],
    }
    const fiatContextValue = {
      ...mockFiatContextValue,
      fromFiatAmount: (amount: number) => amount * 100,
      toFiat: (satoshis?: number) => (satoshis ?? 0) / 100,
    }
    const walletContextValue = {
      ...mockWalletContextValue,
      txs: [tx],
      assetMetadataCache: new Map([
        [
          MUTINYNET_USDT_ASSET_ID,
          {
            metadata: {
              decimals: 2,
              name: 'Tether USD',
              ticker: 'USDT',
            },
          },
        ],
      ]),
      isVerifiedAsset: (assetId: string) => assetId === MUTINYNET_USDT_ASSET_ID,
    }

    render(
      <NavigationContext.Provider value={mockNavigationContextValue}>
        <ConfigContext.Provider value={mockConfigContextValue}>
          <OperatorContext.Provider
            value={{
              ...mockOperatorContextValue,
              operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
            }}
          >
            <FiatContext.Provider value={fiatContextValue}>
              <FlowContext.Provider value={mockFlowContextValue}>
                <WalletContext.Provider value={walletContextValue as any}>
                  <TransactionsList mode='static' />
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </OperatorContext.Provider>
        </ConfigContext.Provider>
      </NavigationContext.Provider>,
    )

    // the 330 sats are just the asset's data carrier, not a price
    expect(screen.getByText('+ 100.00 USD')).toBeInTheDocument()
    expect(screen.queryByText('€3.30')).not.toBeInTheDocument()
    expect(screen.queryByText('€100.00')).not.toBeInTheDocument()
  })

  describe('virtual mode', () => {
    const ROW_HEIGHT = 72
    const VIEWPORT_HEIGHT = 600
    const TX_COUNT = 300

    afterEach(() => {
      vi.restoreAllMocks()
    })

    // jsdom has no layout, so give elements the heights the real Activity screen has:
    // .content is the viewport-sized scroller, the list grows to fit every row, and rows are 72px.
    const mockActivityLayout = () => {
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('content')) return VIEWPORT_HEIGHT
        if (this.classList.contains('activity-list--full')) return TX_COUNT * ROW_HEIGHT
        return 0
      })
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        const height = this.dataset.testid === 'tx-row' ? ROW_HEIGHT : 0
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: height, width: 0, height, toJSON: () => ({}) }
      })
    }

    it('renders only the rows that fit in the scrolling page, not the whole history', () => {
      mockActivityLayout()
      const txs = Array.from({ length: TX_COUNT }, (_, i) => ({
        ...mockWalletContextValue.txs[0],
        roundTxid: `round-${i}`,
        historyKey: `tx-${i}`,
      }))

      render(
        <NavigationContext.Provider value={mockNavigationContextValue}>
          <ConfigContext.Provider value={mockConfigContextValue}>
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider value={mockFlowContextValue}>
                <WalletContext.Provider value={{ ...mockWalletContextValue, txs } as any}>
                  <div className='content'>
                    <TransactionsList />
                  </div>
                </WalletContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </NavigationContext.Provider>,
      )

      const rendered = screen.getAllByTestId('tx-row').length
      // a 600px viewport holds ~9 rows of 72px; overscan adds 5 below
      expect(rendered).toBeGreaterThan(0)
      expect(rendered).toBeLessThan(30)
    })
  })
})
