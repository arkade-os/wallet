import { describe, expect, it } from 'vitest'
import {
  accountChartColorToken,
  designatedAccountCurrency,
  MAINNET_DEPIX_ASSET_ID,
  MAINNET_USDT_ASSET_ID,
  MUTINYNET_DEPIX_ASSET_ID,
  MUTINYNET_USDT_ASSET_ID,
  walletAccountTicker,
  walletAssetLabel,
  walletAssetPresentation,
  walletAssetPresentationForId,
} from '../../lib/accountAssets'

describe('wallet account asset presentation', () => {
  it.each([
    ['BTC', '--account-chart-btc'],
    ['USD', '--account-chart-usd'],
    ['CHF', '--account-chart-chf'],
    ['BRL', '--account-chart-brl'],
    ['CNY', '--account-chart-cny'],
    ['EUR', '--account-chart-eur'],
    ['GBP', '--account-chart-gbp'],
    ['JPY', '--account-chart-jpy'],
  ])('uses the %s flag identity color for account charts', (ticker, colorToken) => {
    expect(accountChartColorToken(ticker)).toBe(colorToken)
  })

  it('uses the brand chart color for an unrecognized asset', () => {
    expect(accountChartColorToken('OTHER')).toBe('--account-chart-default')
  })

  it.each(['USDT', 'USDC', 'AUSD', 'DPIX', 'DEPIX'])('does not infer an account from the %s ticker', (ticker) => {
    expect(walletAccountTicker(ticker)).toBeUndefined()
  })

  it('designates the two verified Mutinynet account assets only', () => {
    expect(designatedAccountCurrency('mutinynet', MUTINYNET_USDT_ASSET_ID)).toBe('USD')
    expect(designatedAccountCurrency('mutinynet', MUTINYNET_DEPIX_ASSET_ID)).toBe('BRL')
    expect(designatedAccountCurrency('bitcoin', MUTINYNET_USDT_ASSET_ID)).toBeUndefined()
    expect(designatedAccountCurrency('bitcoin', MUTINYNET_DEPIX_ASSET_ID)).toBeUndefined()
  })

  it('designates the official mainnet DePix as the BRL account asset', () => {
    expect(designatedAccountCurrency('bitcoin', MAINNET_DEPIX_ASSET_ID)).toBe('BRL')
    expect(designatedAccountCurrency('mutinynet', MAINNET_DEPIX_ASSET_ID)).toBeUndefined()
  })

  it('designates the official mainnet USDT as the USD account asset', () => {
    expect(designatedAccountCurrency('bitcoin', MAINNET_USDT_ASSET_ID)).toBe('USD')
    expect(designatedAccountCurrency('mutinynet', MAINNET_USDT_ASSET_ID)).toBeUndefined()
  })

  it('keeps issuer metadata when no explicit account designation is supplied', () => {
    expect(
      walletAssetPresentation({
        name: 'Tether USD',
        ticker: 'USDT',
        icon: 'https://issuer.example/tether.svg',
      }),
    ).toEqual({ name: 'Tether USD', ticker: 'USDT', icon: 'https://issuer.example/tether.svg' })
  })

  it('uses the fallback asset name without empty ticker parentheses', () => {
    const presentation = walletAssetPresentation(undefined, 'asset-id')

    expect(walletAssetLabel(presentation)).toBe('asset-id')
  })

  it('never renames an unregistered asset to a currency, whatever it calls itself', () => {
    // anyone can mint an asset tickered "USD"; without registry verification
    // it must keep its own metadata identity, not the currency's
    const spoof = { name: 'Totally Real Dollars', ticker: 'USD' }
    expect(walletAssetPresentationForId('mutinynet', 'ff'.repeat(34), () => false, spoof)).toEqual({
      name: 'Totally Real Dollars',
      ticker: 'USD',
      icon: undefined,
    })
  })

  it('renames a registered currency-tickered asset and designates by id', () => {
    const spoofFree = { name: 'US Dollar', ticker: 'USD' }
    expect(walletAssetPresentationForId('mutinynet', 'aa'.repeat(34), () => true, spoofFree)).toEqual({
      name: 'USD',
      ticker: 'USD',
    })
    expect(walletAssetPresentationForId('mutinynet', MUTINYNET_DEPIX_ASSET_ID, () => true, spoofFree)).toEqual({
      name: 'BRL',
      ticker: 'BRL',
      icon: undefined,
    })
  })

  it('shows registered mainnet USDT-CX as the USD account and leaves an unregistered copy alone', () => {
    const tether = { name: 'Tether USD', ticker: 'USDT-CX' }
    expect(walletAssetPresentationForId('bitcoin', MAINNET_USDT_ASSET_ID, () => true, tether)).toEqual({
      name: 'USD',
      ticker: 'USD',
      icon: undefined,
    })
    expect(walletAssetPresentationForId('bitcoin', MAINNET_USDT_ASSET_ID, () => false, tether)).toEqual({
      name: 'Tether USD',
      ticker: 'USDT-CX',
      icon: undefined,
    })
  })
})
