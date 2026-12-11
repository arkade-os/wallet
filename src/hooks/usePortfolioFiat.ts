import Decimal from 'decimal.js'
import { useContext } from 'react'
import { reportingSatsForFiatAmount } from '../lib/fiat'
import { Currencies } from '../lib/types'
import { OperatorContext } from '../providers/operator'
import { FiatContext } from '../providers/fiat'
import { WalletContext } from '../providers/wallet'
import { designatedAccountCurrency, type FiatAccountSourceAsset } from '../lib/accountAssets'

export interface PortfolioRow {
  /** 'btc' for the native bitcoin row, otherwise the asset's on-chain id. */
  assetId: string
  name: string
  ticker: string
  icon?: string
  decimals: number
  /** Raw balance in the asset's smallest unit (sats for BTC, atomic units otherwise).
   * Everything the wallet owns, escrow and awaiting-recovery included — this is
   * the reporting figure, not a spending limit. */
  balance: number | bigint
  /** The spendable subset of {@link balance}, same denomination. Funds locked in
   * a swap covenant, intent-locked or awaiting recovery are excluded, so this is
   * what any selectable amount must be capped at. */
  spendableBalance: number | bigint
  /** Fiat value in the user's selected currency (0 if no price feed). */
  fiatAmount: number
  /** Equivalent value in satoshis, computed via the live BTC price feed. */
  satsEquivalent: number
  /** True if this asset has a price feed and fiatAmount is meaningful. */
  hasFiatPrice: boolean
  /** Fiat currency represented by this product-level account. */
  fiatCurrency?: Currencies
  /** Backing wallet asset used internally to fulfill account actions. */
  sourceAsset?: FiatAccountSourceAsset
}

export interface PortfolioFiat {
  totalFiat: number
  totalSats: number
  rows: PortfolioRow[]
}

/**
 * Aggregates BTC + all asset balances into a single fiat total using the
 * user's configured currency. Recognized fiat-pegged assets use the same
 * price feed as the rest of the wallet.
 */
export function usePortfolioFiat(): PortfolioFiat {
  const { operatorInfo } = useContext(OperatorContext)
  const { balance, availableBalance, assetBalances, availableAssetBalances, assetMetadataCache, isVerifiedAsset } =
    useContext(WalletContext)
  const { toFiat, toFiatAmount } = useContext(FiatContext)
  const bitcoinUnknown = balance < 0

  const rows: PortfolioRow[] = []
  let totalSats = 0

  // bitcoin row first, always present.
  if (!bitcoinUnknown) totalSats += balance
  rows.push({
    assetId: 'btc',
    name: 'Bitcoin',
    ticker: 'BTC',
    decimals: 8,
    balance,
    spendableBalance: availableBalance,
    fiatAmount: toFiat(balance),
    satsEquivalent: balance,
    hasFiatPrice: true,
  })

  // Non-bitcoin asset rows from real SDK data.
  for (const ab of assetBalances) {
    const meta = assetMetadataCache.get(ab.assetId)?.metadata
    const assetDecimals = meta?.decimals ?? 0
    // absent from availableAssets means every unit of it is escrowed, locked or
    // awaiting recovery — owned, but nothing of it is selectable
    const spendableAmount = availableAssetBalances.find((a) => a.assetId === ab.assetId)?.amount ?? BigInt(0)
    // only verified asset IDs may claim currency-account treatment
    const sourceFiat = isVerifiedAsset(ab.assetId)
      ? designatedAccountCurrency(operatorInfo.network, ab.assetId)
      : undefined

    if (sourceFiat) {
      // the backing asset fulfills sends, so it carries the spendable amount;
      // the row's own `balance` stays owned for display and the fiat total
      const sourceAsset: FiatAccountSourceAsset = {
        assetId: ab.assetId,
        balance: BigInt(spendableAmount),
        decimals: assetDecimals,
      }
      const amount = Decimal.div(ab.amount.toString(), Decimal.pow(10, assetDecimals)).toNumber()
      // Spending conversions floor to whole sats; retain fractional sats for reporting.
      const satsEquivalent = reportingSatsForFiatAmount(amount, sourceFiat, toFiatAmount)
      const fiatAmount = toFiat(satsEquivalent)
      totalSats += satsEquivalent
      rows.push({
        assetId: ab.assetId,
        name: sourceFiat,
        ticker: sourceFiat,
        decimals: assetDecimals,
        balance: BigInt(ab.amount),
        spendableBalance: BigInt(spendableAmount),
        fiatAmount,
        satsEquivalent,
        hasFiatPrice: true,
        fiatCurrency: sourceFiat,
        sourceAsset,
      })
      continue
    }

    rows.push({
      assetId: ab.assetId,
      name: meta?.name ?? `Asset ${ab.assetId.slice(0, 8)}...`,
      ticker: meta?.ticker?.trim().toUpperCase() ?? 'TKN',
      icon: meta?.icon,
      decimals: assetDecimals,
      balance: ab.amount,
      spendableBalance: spendableAmount,
      fiatAmount: 0,
      satsEquivalent: 0,
      hasFiatPrice: false,
    })
  }

  return {
    totalFiat: bitcoinUnknown ? 0 : toFiat(totalSats),
    totalSats: bitcoinUnknown ? -1 : totalSats,
    rows,
  }
}
