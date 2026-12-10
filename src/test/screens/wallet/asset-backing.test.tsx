import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MAINNET_DEPIX_ASSET_ID, MAINNET_USDT_ASSET_ID, MUTINYNET_USDT_ASSET_ID } from '../../../lib/accountAssets'
import AssetBackingSection from '../../../screens/Wallet/AssetBackingSection'
import { OperatorContext } from '../../../providers/operator'
import { WalletContext } from '../../../providers/wallet'
import { mockOperatorContextValue, mockWalletContextValue } from '../mocks'

function renderBacking(
  assetId: string,
  walletOverrides: Record<string, unknown> = {},
  network: 'bitcoin' | 'mutinynet' = 'bitcoin',
) {
  return render(
    <OperatorContext.Provider
      value={{
        ...mockOperatorContextValue,
        operatorInfo: { ...mockOperatorContextValue.operatorInfo, network },
      }}
    >
      <WalletContext.Provider
        value={
          {
            ...mockWalletContextValue,
            wallet: { ...mockWalletContextValue.wallet, network },
            ...walletOverrides,
          } as any
        }
      >
        <AssetBackingSection assetId={assetId} decimals={8} />
      </WalletContext.Provider>
    </OperatorContext.Provider>,
  )
}

describe('Asset backing section', () => {
  it('links a mainnet asset to arkade.space and keeps DePix with its issuer', () => {
    renderBacking(MAINNET_DEPIX_ASSET_ID, {
      assetMetadataCache: new Map([
        [
          MAINNET_DEPIX_ASSET_ID,
          {
            supply: BigInt(20_400_002) * BigInt(100_000_000),
            metadata: { decimals: 8, name: 'Decentralized Pix', ticker: 'DEPIX' },
          },
        ],
      ]),
    })

    expect(screen.getByRole('region', { name: 'About' })).toBeInTheDocument()
    expect(screen.getByText('Issued by')).toBeInTheDocument()
    expect(screen.getByText('Eulen')).toBeInTheDocument()
    expect(screen.getByText('20,400,002 DEPIX')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Explorer/ })).toHaveAttribute(
      'href',
      `https://arkade.space/asset/${MAINNET_DEPIX_ASSET_ID}`,
    )
    expect(screen.queryByRole('link', { name: /Docs/ })).not.toBeInTheDocument()
    expect(screen.queryByText('Decentralized Pix')).not.toBeInTheDocument()
  })

  it('links mutinynet USDT to the mutinynet explorer and to the Typhoon docs', () => {
    renderBacking(MUTINYNET_USDT_ASSET_ID, {}, 'mutinynet')

    expect(screen.getByText('Wrapped by')).toBeInTheDocument()
    expect(screen.getByText('Typhoon')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Explorer/ })).toHaveAttribute(
      'href',
      `https://explorer.mutinynet.arkade.sh/asset/${MUTINYNET_USDT_ASSET_ID}`,
    )
    const docs = screen.getByRole('link', { name: /Docs/ })
    expect(docs).toHaveAttribute('href', 'https://docs.arkadewrap.com')
    expect(docs).toHaveAttribute('target', '_blank')
    expect(docs).toHaveAttribute('rel', 'noopener noreferrer')
  })

  it('loads circulating supply from asset details', async () => {
    const setCacheEntry = vi.fn().mockReturnValue({ cachedAt: 0 })
    const details = {
      assetId: MAINNET_USDT_ASSET_ID,
      supply: BigInt(500_000),
      metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' },
    }
    let resolveDetails: (value: typeof details) => void = () => {}
    const getAssetDetails = vi.fn().mockImplementation(
      () =>
        new Promise<typeof details>((resolve) => {
          resolveDetails = resolve
        }),
    )

    renderBacking(MAINNET_USDT_ASSET_ID, {
      assetMetadataCache: new Map(),
      setCacheEntry,
      svcWallet: { assetManager: { getAssetDetails } },
    })

    expect(screen.getByText('Loading supply…')).toBeInTheDocument()
    resolveDetails(details)
    await waitFor(() => expect(screen.getByText('5,000 USDT')).toBeInTheDocument())
    expect(setCacheEntry).toHaveBeenCalledWith(MAINNET_USDT_ASSET_ID, details)
    expect(screen.queryByText('Tether USD')).not.toBeInTheDocument()
  })

  it('ignores asset details that arrive after the section unmounts', async () => {
    const setCacheEntry = vi.fn().mockReturnValue({ cachedAt: 0 })
    const details = {
      assetId: MAINNET_USDT_ASSET_ID,
      supply: BigInt(500_000),
      metadata: { decimals: 2, name: 'Tether USD', ticker: 'USDT' },
    }
    let resolveDetails: (value: typeof details) => void = () => {}
    const getAssetDetails = vi.fn().mockImplementation(
      () =>
        new Promise<typeof details>((resolve) => {
          resolveDetails = resolve
        }),
    )

    const { unmount } = renderBacking(MAINNET_USDT_ASSET_ID, {
      assetMetadataCache: new Map(),
      setCacheEntry,
      svcWallet: { assetManager: { getAssetDetails } },
    })

    expect(screen.getByText('Loading supply…')).toBeInTheDocument()
    unmount()
    await act(async () => {
      resolveDetails(details)
    })

    expect(setCacheEntry).not.toHaveBeenCalled()
  })

  it('shows supply as unavailable when asset details cannot be loaded', async () => {
    const getAssetDetails = vi.fn().mockRejectedValue(new Error('offline'))

    renderBacking(MAINNET_USDT_ASSET_ID, {
      assetMetadataCache: new Map(),
      svcWallet: { assetManager: { getAssetDetails } },
    })

    await waitFor(() => expect(screen.getByText('Unavailable')).toBeInTheDocument())
    expect(screen.getByText('USDT')).toBeInTheDocument()
  })

  it('renders nothing for an asset without a backing profile', () => {
    renderBacking('ab'.repeat(34))

    expect(screen.queryByRole('region', { name: 'About' })).not.toBeInTheDocument()
  })
})
