import { describe, expect, it } from 'vitest'
import {
  MAINNET_DEPIX_ASSET_ID,
  MAINNET_USDT_ASSET_ID,
  MUTINYNET_DEPIX_ASSET_ID,
  MUTINYNET_USDT_ASSET_ID,
} from '../../lib/accountAssets'
import { backingProfileForAsset, formatCirculatingSupply } from '../../lib/backingAssets'
import { assetExplorerUrl, getAssetURL } from '../../lib/explorers'

describe('backing asset profiles', () => {
  it('pins DePix on both networks to Eulen', () => {
    for (const assetId of [MAINNET_DEPIX_ASSET_ID, MUTINYNET_DEPIX_ASSET_ID]) {
      const profile = backingProfileForAsset(assetId)
      expect(profile).toMatchObject({
        account: 'BRL',
        name: 'DePix',
        ticker: 'DEPIX',
        issuer: 'Eulen',
        kind: 'issued',
        descriptionKey: 'backingDepix',
      })
      expect(profile?.docsUrl).toBeUndefined()
    }
  })

  it('pins USDT on both networks to the Typhoon wrap', () => {
    for (const assetId of [MAINNET_USDT_ASSET_ID, MUTINYNET_USDT_ASSET_ID]) {
      expect(backingProfileForAsset(assetId)).toMatchObject({
        account: 'USD',
        name: 'USDT',
        ticker: 'USDT',
        issuer: 'Typhoon',
        kind: 'wrap',
        descriptionKey: 'backingUsdt',
        docsUrl: 'https://docs.arkadewrap.com',
      })
    }
  })

  it('does not treat a lookalike id as a known backing asset', () => {
    expect(backingProfileForAsset(`${'ab'.repeat(34)}`)).toBeUndefined()
    expect(backingProfileForAsset(undefined)).toBeUndefined()
    expect(backingProfileForAsset('btc')).toBeUndefined()
  })

  it('formats circulating supply in full, without a compact suffix', () => {
    expect(formatCirculatingSupply(BigInt(20_400_002) * BigInt(100_000_000), 8, 'DEPIX')).toBe('20,400,002 DEPIX')
    expect(formatCirculatingSupply(BigInt(12_345_678), 2, 'USDT')).toBe('123,456.78 USDT')
  })
})

describe('asset explorer urls', () => {
  const assetId = MAINNET_USDT_ASSET_ID

  it('links mainnet assets to arkade.space', () => {
    expect(assetExplorerUrl(assetId, 'bitcoin')).toBe(`https://arkade.space/asset/${assetId}`)
    expect(getAssetURL(assetId, { network: 'bitcoin', nextRollover: 0 })).toBe(`https://arkade.space/asset/${assetId}`)
  })

  it('links mutinynet assets to the mutinynet explorer', () => {
    expect(assetExplorerUrl(assetId, 'mutinynet')).toBe(`https://explorer.mutinynet.arkade.sh/asset/${assetId}`)
  })

  it('omits the link when the network has no explorer', () => {
    expect(assetExplorerUrl(assetId, '')).toBe('')
    expect(assetExplorerUrl(assetId, undefined)).toBe('')
  })
})
