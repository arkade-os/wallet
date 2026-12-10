import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import AccountDetail from '../../../screens/Wallet/AccountDetail'
import { ConfigContext } from '../../../providers/config'
import { FiatContext } from '../../../providers/fiat'
import { FlowContext } from '../../../providers/flow'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { WalletContext } from '../../../providers/wallet'
import { Currencies } from '../../../lib/types'
import { OperatorContext } from '../../../providers/operator'
import { AssetsContext } from '../../../providers/assets'
import { MUTINYNET_DEPIX_ASSET_ID, MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import {
  mockConfigContextValue,
  mockOperatorContextValue,
  mockFiatContextValue,
  mockFlowContextValue,
  mockNavigationContextValue,
  mockTxInfo,
  mockWalletContextValue,
} from '../mocks'

vi.mock('liveline', () => ({
  Liveline: ({ data }: { data: unknown[] }) => <div data-testid='liveline-chart' data-point-count={data.length} />,
}))

describe('Account detail screen', () => {
  it('keeps the BRL chart available when historical cross-rate data fails', async () => {
    const sourceAssetId = MUTINYNET_DEPIX_ASSET_ID
    const fetchMock = vi.fn().mockRejectedValue(new Error('BRL history unavailable'))
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal(
      'ResizeObserver',
      vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() })),
    )

    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
        }}
      >
        <AssetsContext.Provider value={{ isRegistered: (assetId) => assetId === sourceAssetId }}>
          <ConfigContext.Provider
            value={{
              ...mockConfigContextValue,
              config: {
                ...mockConfigContextValue.config,
                currency: Currencies.EUR,
                importedAssets: [sourceAssetId],
              },
            }}
          >
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider
                value={{
                  ...mockFlowContextValue,
                  assetInfo: { assetId: sourceAssetId, supply: BigInt(0) },
                }}
              >
                <NavigationContext.Provider value={mockNavigationContextValue}>
                  <WalletContext.Provider
                    value={
                      {
                        ...mockWalletContextValue,
                        isVerifiedAsset: (assetId: string) => assetId === sourceAssetId,
                        assetBalances: [{ assetId: sourceAssetId, amount: BigInt(200_000_000_000) }],
                        availableAssetBalances: [{ assetId: sourceAssetId, amount: BigInt(200_000_000_000) }],
                        assetMetadataCache: new Map([
                          [
                            sourceAssetId,
                            {
                              assetId: sourceAssetId,
                              supply: BigInt(20_400_002) * BigInt(100_000_000),
                              metadata: {
                                decimals: 8,
                                name: 'Decentralized Pix',
                                ticker: 'DEPIX',
                              },
                            },
                          ],
                        ]),
                        txs: [],
                      } as any
                    }
                  >
                    <AccountDetail />
                  </WalletContext.Provider>
                </NavigationContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </AssetsContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByRole('heading', { name: 'BRL' })).toBeInTheDocument()
    expect(screen.getByText('2,000.00 BRL')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'About' })).toBeInTheDocument()
    expect(screen.getByText('DePix')).toBeInTheDocument()
    expect(screen.getByText('Eulen')).toBeInTheDocument()
    expect(screen.getByText('Issued by')).toBeInTheDocument()
    expect(screen.getByText(/pegged 1:1 to the Brazilian real/)).toBeInTheDocument()
    expect(screen.getByText(/Since September 2026/)).toBeInTheDocument()
    expect(screen.getByText('20,400,002 DEPIX')).toBeInTheDocument()
    const explorer = screen.getByRole('link', { name: /Explorer/ })
    expect(explorer).toHaveAttribute('href', `https://explorer.mutinynet.arkade.sh/asset/${sourceAssetId}`)
    expect(explorer).toHaveAttribute('target', '_blank')
    expect(explorer).toHaveAttribute('rel', 'noopener noreferrer')
    expect(screen.queryByRole('link', { name: /Docs/ })).not.toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('liveline-chart')).toBeInTheDocument())
    expect(Number(screen.getByTestId('liveline-chart').getAttribute('data-point-count'))).toBeGreaterThan(3)
    expect(screen.queryByText('Price history unavailable')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalled()
  })

  it('shows a USD account backed by the Typhoon USDT wrap', async () => {
    const sourceAssetId = MUTINYNET_USDT_ASSET_ID
    const navigate = vi.fn()
    const setSendInfo = vi.fn()
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    vi.stubGlobal(
      'ResizeObserver',
      vi.fn(() => ({ observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() })),
    )

    render(
      <OperatorContext.Provider
        value={{
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
        }}
      >
        <AssetsContext.Provider value={{ isRegistered: (assetId) => assetId === sourceAssetId }}>
          <ConfigContext.Provider
            value={{
              ...mockConfigContextValue,
              config: {
                ...mockConfigContextValue.config,
                currency: Currencies.USD,
                importedAssets: [sourceAssetId],
              },
            }}
          >
            <FiatContext.Provider value={mockFiatContextValue}>
              <FlowContext.Provider
                value={{
                  ...mockFlowContextValue,
                  assetInfo: { assetId: sourceAssetId, supply: BigInt(0) },
                  setSendInfo,
                }}
              >
                <NavigationContext.Provider value={{ ...mockNavigationContextValue, navigate }}>
                  <WalletContext.Provider
                    value={
                      {
                        ...mockWalletContextValue,
                        isVerifiedAsset: (assetId: string) => assetId === sourceAssetId,
                        assetBalances: [{ assetId: sourceAssetId, amount: BigInt(10_000) }],
                        availableAssetBalances: [{ assetId: sourceAssetId, amount: BigInt(10_000) }],
                        assetMetadataCache: new Map([
                          [
                            sourceAssetId,
                            {
                              assetId: sourceAssetId,
                              supply: BigInt(12_345_678),
                              metadata: {
                                decimals: 2,
                                icon: 'https://issuer.example/tether.svg',
                                name: 'Tether USD',
                                ticker: 'USDT',
                              },
                            },
                          ],
                        ]),
                        txs: [
                          {
                            ...mockTxInfo,
                            amount: 0,
                            assets: [{ assetId: sourceAssetId, amount: BigInt(2_500) }],
                          },
                        ],
                      } as any
                    }
                  >
                    <AccountDetail />
                  </WalletContext.Provider>
                </NavigationContext.Provider>
              </FlowContext.Provider>
            </FiatContext.Provider>
          </ConfigContext.Provider>
        </AssetsContext.Provider>
      </OperatorContext.Provider>,
    )

    expect(screen.getByRole('heading', { name: 'USD' })).toBeInTheDocument()
    expect(screen.getByText('$1.00')).toBeInTheDocument()
    expect(screen.getByText('100.00 USD')).toBeInTheDocument()
    expect(screen.getByText('$100.00')).toBeInTheDocument()
    expect(screen.getByText('+ $25.00')).toBeInTheDocument()
    expect(screen.getByText('+ 25.00 USD')).toBeInTheDocument()
    expect(screen.getByTestId('liveline-chart')).toBeInTheDocument()
    expect(Number(screen.getByTestId('liveline-chart').getAttribute('data-point-count'))).toBeGreaterThan(3)
    expect(screen.getByRole('region', { name: 'About' })).toBeInTheDocument()
    expect(screen.getByText('USDT')).toBeInTheDocument()
    expect(screen.getByText('Typhoon')).toBeInTheDocument()
    expect(screen.getByText('Wrapped by')).toBeInTheDocument()
    expect(screen.getByText(/a wrap issued by Typhoon/)).toBeInTheDocument()
    expect(screen.getByText('123,456.78 USDT')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Docs/ })).toHaveAttribute('href', 'https://docs.arkadewrap.com')
    expect(screen.getByRole('link', { name: /Explorer/ })).toHaveAttribute(
      'href',
      `https://explorer.mutinynet.arkade.sh/asset/${sourceAssetId}`,
    )
    expect(screen.queryByText('Tether USD')).not.toBeInTheDocument()
    expect(screen.queryByText('+ 25.00 USDT')).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    await waitFor(() => {
      expect(setSendInfo).toHaveBeenCalledWith(
        expect.objectContaining({
          account: expect.objectContaining({
            assetId: sourceAssetId,
            amount: BigInt(0),
            balance: BigInt(10_000),
            ticker: 'USD',
            source: { assetId: sourceAssetId, balance: BigInt(10_000), decimals: 2 },
          }),
        }),
      )
      expect(navigate).toHaveBeenCalledWith(Pages.SendForm)
    })
  })
})
