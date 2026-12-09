import { renderHook } from '@testing-library/react'
import { ReactNode } from 'react'
import { describe, expect, it } from 'vitest'
import { Currencies } from '../../lib/types'
import { MAINNET_USDT_ASSET_ID, MUTINYNET_DEPIX_ASSET_ID, MUTINYNET_USDT_ASSET_ID } from '../../lib/accountAssets'
import { usePortfolioFiat } from '../../hooks/usePortfolioFiat'
import { OperatorContext } from '../../providers/operator'
import { FiatContext } from '../../providers/fiat'
import { WalletContext } from '../../providers/wallet'
import { mockOperatorContextValue, mockFiatContextValue, mockWalletContextValue } from '../screens/mocks'

const assetDetails = (assetId: string, ticker: string, decimals = 2) => ({
  assetId,
  cachedAt: Date.now(),
  metadata: { decimals, name: ticker, ticker },
  supply: BigInt(1_000_000),
})

function wrapper({
  children,
  network = 'mutinynet',
  verified = true,
  depixAmount,
}: {
  children: ReactNode
  network?: string
  verified?: boolean
  depixAmount?: bigint
}) {
  const hasFractionalDepix = depixAmount !== undefined
  const assetBalances = [
    { assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_234) },
    { assetId: MUTINYNET_DEPIX_ASSET_ID, amount: depixAmount ?? BigInt(2_000) },
  ]
  const assetMetadataCache = new Map([
    [MUTINYNET_USDT_ASSET_ID, assetDetails(MUTINYNET_USDT_ASSET_ID, 'USDT')],
    [MUTINYNET_DEPIX_ASSET_ID, assetDetails(MUTINYNET_DEPIX_ASSET_ID, 'DEPIX', hasFractionalDepix ? 8 : 2)],
  ])
  return (
    <OperatorContext.Provider
      value={
        { ...mockOperatorContextValue, operatorInfo: { ...mockOperatorContextValue.operatorInfo, network } } as any
      }
    >
      <FiatContext.Provider
        value={{
          ...mockFiatContextValue,
          toFiat: (sats?: number) => sats ?? 0,
          toFiatAmount: (sats: number, currency: Currencies) =>
            currency === Currencies.USD ? sats / 1_000 : currency === Currencies.BRL ? sats / 200 : 0,
        }}
      >
        <WalletContext.Provider
          value={
            {
              ...mockWalletContextValue,
              balance: 500,
              availableBalance: 500,
              assetBalances,
              availableAssetBalances: assetBalances,
              assetMetadataCache,
              isVerifiedAsset: () => verified,
            } as any
          }
        >
          {children}
        </WalletContext.Provider>
      </FiatContext.Provider>
    </OperatorContext.Provider>
  )
}

// a verified asset with a fiat-like ticker but no explicit designation
const makeChfWrapper = (isVerifiedAsset: (assetId: string) => boolean) => {
  return ({ children }: { children: ReactNode }) => (
    <OperatorContext.Provider
      value={
        {
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
        } as any
      }
    >
      <FiatContext.Provider
        value={{
          ...mockFiatContextValue,
          toFiat: (sats?: number) => sats ?? 0,
          toFiatAmount: (sats: number, currency: Currencies) => (currency === Currencies.CHF ? sats / 2000 : 0),
        }}
      >
        <WalletContext.Provider
          value={
            {
              ...mockWalletContextValue,
              balance: 1000,
              availableBalance: 1000,
              assetBalances: [{ assetId: 'chf-asset', amount: BigInt(2000) }],
              availableAssetBalances: [{ assetId: 'chf-asset', amount: BigInt(2000) }],
              assetMetadataCache: new Map([['chf-asset', assetDetails('chf-asset', 'CHF')]]),
              isVerifiedAsset,
            } as any
          }
        >
          {children}
        </WalletContext.Provider>
      </FiatContext.Provider>
    </OperatorContext.Provider>
  )
}

/** Owned exceeds spendable — the shape a swap covenant produces, where the
 * escrowed VTXO is still the wallet's but generic spending refuses it. */
function escrowWrapper({ children }: { children: ReactNode }) {
  return (
    <OperatorContext.Provider
      value={
        {
          ...mockOperatorContextValue,
          operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'mutinynet' },
        } as any
      }
    >
      <FiatContext.Provider
        value={{
          ...mockFiatContextValue,
          toFiat: (sats?: number) => sats ?? 0,
          toFiatAmount: (sats: number, currency: Currencies) => (currency === Currencies.USD ? sats / 1_000 : 0),
        }}
      >
        <WalletContext.Provider
          value={
            {
              ...mockWalletContextValue,
              balance: 500,
              availableBalance: 200,
              assetBalances: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_234) }],
              availableAssetBalances: [{ assetId: MUTINYNET_USDT_ASSET_ID, amount: BigInt(1_000) }],
              assetMetadataCache: new Map([[MUTINYNET_USDT_ASSET_ID, assetDetails(MUTINYNET_USDT_ASSET_ID, 'USDT')]]),
              isVerifiedAsset: () => true,
            } as any
          }
        >
          {children}
        </WalletContext.Provider>
      </FiatContext.Provider>
    </OperatorContext.Provider>
  )
}

describe('usePortfolioFiat', () => {
  it('retains tiny owned balances and sub-sat valuation without increasing account spending limits', () => {
    const { result } = renderHook(() => usePortfolioFiat(), {
      wrapper: ({ children }) => wrapper({ children, depixAmount: BigInt(420000) }),
    })
    const row = result.current.rows.find((entry) => entry.assetId === MUTINYNET_DEPIX_ASSET_ID)
    expect(row).toMatchObject({
      balance: BigInt(420000),
      spendableBalance: BigInt(420000),
      sourceAsset: { balance: BigInt(420000), decimals: 8 },
    })
    expect(row?.fiatAmount).toBeCloseTo(0.84)
    expect(row?.satsEquivalent).toBeCloseTo(0.84)
    expect(result.current.totalSats).toBeCloseTo(12840.84)
  })

  it('retains fractional sats when a fiat holding is worth more than one sat', () => {
    const { result } = renderHook(() => usePortfolioFiat(), {
      wrapper: ({ children }) => wrapper({ children, depixAmount: BigInt(920000) }),
    })
    const row = result.current.rows.find((entry) => entry.assetId === MUTINYNET_DEPIX_ASSET_ID)

    expect(row?.fiatAmount).toBeCloseTo(1.84)
    expect(row?.satsEquivalent).toBeCloseTo(1.84)
    expect(result.current.totalSats).toBeCloseTo(12841.84)
  })

  it('reports owned holdings but caps the spendable figure at what generic spending accepts', () => {
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: escrowWrapper })

    const btcRow = result.current.rows.find((row) => row.assetId === 'btc')
    expect(btcRow?.balance).toBe(500)
    expect(btcRow?.spendableBalance).toBe(200)

    // the account's backing asset fulfills sends, so it carries the spendable
    // amount; the row keeps reporting the full holding
    expect(result.current.rows.find((row) => row.assetId === MUTINYNET_USDT_ASSET_ID)).toMatchObject({
      balance: BigInt(1_234),
      spendableBalance: BigInt(1_000),
      sourceAsset: { assetId: MUTINYNET_USDT_ASSET_ID, balance: BigInt(1_000), decimals: 2 },
    })

    // escrow is still the wallet's money, so the portfolio total keeps it
    expect(result.current.totalSats).toBe(500 + 12_340)
  })

  it('treats an asset absent from availableAssets as entirely unspendable', () => {
    const lockedWrapper = ({ children }: { children: ReactNode }) => (
      <WalletContext.Provider
        value={
          {
            ...mockWalletContextValue,
            balance: 500,
            availableBalance: 500,
            assetBalances: [{ assetId: 'locked-asset', amount: BigInt(9_000) }],
            availableAssetBalances: [],
            assetMetadataCache: new Map([['locked-asset', assetDetails('locked-asset', 'LOCK')]]),
            isVerifiedAsset: () => true,
          } as any
        }
      >
        {children}
      </WalletContext.Provider>
    )
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: lockedWrapper })
    const row = result.current.rows.find((candidate) => candidate.assetId === 'locked-asset')

    expect(row?.balance).toBe(BigInt(9_000))
    expect(row?.spendableBalance).toBe(BigInt(0))
  })

  it('creates separate verified Mutinynet USD and BRL accounts and includes both in the total', () => {
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper })

    expect(result.current.rows.find((row) => row.assetId === MUTINYNET_USDT_ASSET_ID)).toMatchObject({
      name: 'USD',
      ticker: 'USD',
      balance: BigInt(1_234),
      sourceAsset: { assetId: MUTINYNET_USDT_ASSET_ID, balance: BigInt(1_234), decimals: 2 },
    })
    expect(result.current.rows.find((row) => row.assetId === MUTINYNET_DEPIX_ASSET_ID)).toMatchObject({
      name: 'BRL',
      ticker: 'BRL',
      balance: BigInt(2_000),
      sourceAsset: { assetId: MUTINYNET_DEPIX_ASSET_ID, balance: BigInt(2_000), decimals: 2 },
    })
    expect(result.current.totalSats).toBe(16_840)
  })

  it('does not count an unverified asset toward the portfolio total', () => {
    const unverifiedWrapper = ({ children }: { children: ReactNode }) => wrapper({ children, verified: false })
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: unverifiedWrapper })

    expect(result.current.totalSats).toBe(500)
    expect(result.current.rows.find((row) => row.assetId === MUTINYNET_USDT_ASSET_ID)?.ticker).toBe('USDT')
  })

  it('maps the verified mainnet USDT issuance to the USD account', () => {
    const mainnetUsdtWrapper = ({ children }: { children: ReactNode }) => (
      <OperatorContext.Provider
        value={
          {
            ...mockOperatorContextValue,
            operatorInfo: { ...mockOperatorContextValue.operatorInfo, network: 'bitcoin' },
          } as any
        }
      >
        <FiatContext.Provider
          value={{
            ...mockFiatContextValue,
            toFiat: (sats?: number) => sats ?? 0,
            toFiatAmount: (sats: number, currency: Currencies) => (currency === Currencies.USD ? sats / 1_000 : 0),
          }}
        >
          <WalletContext.Provider
            value={
              {
                ...mockWalletContextValue,
                balance: 500,
                availableBalance: 500,
                assetBalances: [{ assetId: MAINNET_USDT_ASSET_ID, amount: BigInt(1_500_000) }],
                availableAssetBalances: [{ assetId: MAINNET_USDT_ASSET_ID, amount: BigInt(1_500_000) }],
                assetMetadataCache: new Map([
                  [MAINNET_USDT_ASSET_ID, assetDetails(MAINNET_USDT_ASSET_ID, 'USDT-CX', 6)],
                ]),
                isVerifiedAsset: (assetId: string) => assetId === MAINNET_USDT_ASSET_ID,
              } as any
            }
          >
            {children}
          </WalletContext.Provider>
        </FiatContext.Provider>
      </OperatorContext.Provider>
    )
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: mainnetUsdtWrapper })

    expect(result.current.rows.find((row) => row.assetId === MAINNET_USDT_ASSET_ID)).toMatchObject({
      name: 'USD',
      ticker: 'USD',
      fiatCurrency: Currencies.USD,
      decimals: 6,
      balance: BigInt(1_500_000),
      sourceAsset: { assetId: MAINNET_USDT_ASSET_ID, balance: BigInt(1_500_000), decimals: 6 },
    })
    // 1.50 USD at the mock rate of 1 USD = 1000 sats, on top of the 500 sat bitcoin row
    expect(result.current.totalSats).toBe(2_000)
  })

  it('does not apply Mutinynet designations on Mainnet', () => {
    const mainnetWrapper = ({ children }: { children: ReactNode }) => wrapper({ children, network: 'bitcoin' })
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: mainnetWrapper })

    expect(result.current.totalSats).toBe(500)
    expect(result.current.rows.some((row) => row.fiatCurrency)).toBe(false)
  })

  it('does not treat a verified but undesignated fiat-like ticker as a currency account', () => {
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: makeChfWrapper(() => true) })
    const chfRow = result.current.rows.find((row) => row.assetId === 'chf-asset')

    expect(chfRow?.fiatAmount).toBe(0)
    expect(chfRow?.hasFiatPrice).toBe(false)
    expect(result.current.totalSats).toBe(1000)
  })

  it('does not assign a fiat price to unverified assets, even with a fiat-like ticker', () => {
    const { result } = renderHook(() => usePortfolioFiat(), { wrapper: makeChfWrapper(() => false) })
    const chfRow = result.current.rows.find((row) => row.assetId === 'chf-asset')

    expect(chfRow?.fiatAmount).toBe(0)
    expect(chfRow?.satsEquivalent).toBe(0)
    expect(chfRow?.hasFiatPrice).toBe(false)
    expect(result.current.totalFiat).toBe(1000)
    expect(result.current.totalSats).toBe(1000)
  })
})
