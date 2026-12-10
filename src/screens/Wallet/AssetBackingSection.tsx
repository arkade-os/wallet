import type { NetworkName } from '@arkade-os/sdk'
import { motion } from 'framer-motion'
import { useContext, useEffect, useId, useRef, useState } from 'react'
import { useReducedMotion } from '../../hooks/useReducedMotion'
import ExternalLinkIcon from '../../icons/ExternalLink'
import { walletLoadInChild } from '../../lib/animations'
import { backingProfileForAsset, formatCirculatingSupply, type BackingAssetProfile } from '../../lib/backingAssets'
import { assetExplorerUrl } from '../../lib/explorers'
import { hapticLight } from '../../lib/haptics'
import { consoleError } from '../../lib/logs'
import { useTranslation } from '../../providers/language'
import { OperatorContext } from '../../providers/operator'
import { WalletContext } from '../../providers/wallet'

export default function AssetBackingSection({ assetId, decimals }: { assetId: string; decimals: number }) {
  const profile = backingProfileForAsset(assetId)
  const { operatorInfo } = useContext(OperatorContext)
  const { assetMetadataCache, setCacheEntry, svcWallet, wallet } = useContext(WalletContext)
  const { t } = useTranslation()
  const prefersReduced = useReducedMotion()
  const headingId = useId()

  const cached = assetMetadataCache.get(assetId)
  const cachedSupply = typeof cached?.supply === 'bigint' ? cached.supply : undefined
  const cachedDecimals = cached?.metadata?.decimals
  const [supply, setSupply] = useState<bigint | undefined>(cachedSupply)
  const [supplyDecimals, setSupplyDecimals] = useState(typeof cachedDecimals === 'number' ? cachedDecimals : decimals)
  const [supplyReady, setSupplyReady] = useState(cachedSupply !== undefined || !svcWallet)
  const setCacheEntryRef = useRef(setCacheEntry)
  setCacheEntryRef.current = setCacheEntry

  useEffect(() => {
    if (!profile) return
    const entry = assetMetadataCache.get(assetId)
    const knownSupply = typeof entry?.supply === 'bigint' ? entry.supply : undefined
    setSupply(knownSupply)
    setSupplyDecimals(typeof entry?.metadata?.decimals === 'number' ? entry.metadata.decimals : decimals)
    if (!svcWallet) {
      setSupplyReady(true)
      return
    }
    setSupplyReady(knownSupply !== undefined)
    let cancelled = false
    svcWallet.assetManager
      .getAssetDetails(assetId)
      .then((details) => {
        if (cancelled) return
        if (!details || typeof details.supply !== 'bigint') {
          setSupplyReady(true)
          return
        }
        setCacheEntryRef.current(assetId, details)
        setSupply(details.supply)
        if (typeof details.metadata?.decimals === 'number') setSupplyDecimals(details.metadata.decimals)
        setSupplyReady(true)
      })
      .catch((err) => {
        if (cancelled) return
        consoleError(err, 'error loading backing asset supply')
        setSupplyReady(true)
      })
    return () => {
      cancelled = true
    }
  }, [assetId, assetMetadataCache, decimals, profile, svcWallet])

  if (!profile) return null

  const network = (wallet.network || operatorInfo.network) as NetworkName | ''
  const explorerUrl = assetExplorerUrl(assetId, network)
  const description = backingDescription(profile, t)
  const supplyText =
    supply !== undefined
      ? formatCirculatingSupply(supply, supplyDecimals, profile.ticker)
      : supplyReady
        ? t('accounts.supplyUnavailable')
        : t('accounts.loadingSupply')

  return (
    <motion.section
      className='asset-detail-about'
      aria-labelledby={headingId}
      variants={prefersReduced ? undefined : walletLoadInChild}
    >
      <div className='asset-detail-section-header'>
        <h2 id={headingId}>{t('accounts.about')}</h2>
      </div>
      <p className='asset-detail-about__copy'>{description}</p>
      <div className='asset-detail-facts'>
        <div className='asset-detail-fact'>
          <span>{t('accounts.backedBy')}</span>
          <strong>{profile.name}</strong>
        </div>
        <div className='asset-detail-fact'>
          <span>{profile.kind === 'wrap' ? t('accounts.wrappedBy') : t('accounts.issuedBy')}</span>
          <strong>{profile.issuer}</strong>
        </div>
        <div className='asset-detail-fact'>
          <span>{t('accounts.circulatingSupply')}</span>
          <strong className={supply === undefined ? 'asset-detail-fact__muted' : undefined}>{supplyText}</strong>
        </div>
        {explorerUrl ? (
          <a
            className='asset-detail-fact focusable'
            href={explorerUrl}
            target='_blank'
            rel='noopener noreferrer'
            onClick={() => hapticLight()}
          >
            <span>{t('accounts.explorer')}</span>
            <strong>
              {linkHost(explorerUrl)}
              <ExternalMark />
            </strong>
          </a>
        ) : null}
        {profile.docsUrl ? (
          <a
            className='asset-detail-fact focusable'
            href={profile.docsUrl}
            target='_blank'
            rel='noopener noreferrer'
            onClick={() => hapticLight()}
          >
            <span>{t('accounts.docs')}</span>
            <strong>
              {linkHost(profile.docsUrl)}
              <ExternalMark />
            </strong>
          </a>
        ) : null}
      </div>
    </motion.section>
  )
}

function backingDescription(
  profile: BackingAssetProfile,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const account = profile.account
  switch (profile.descriptionKey) {
    case 'backingDepix':
      return t('accounts.backingDepix', { account })
    case 'backingUsdt':
      return t('accounts.backingUsdt', { account })
  }
}

function ExternalMark() {
  return (
    <span className='asset-detail-fact__external' aria-hidden='true'>
      <ExternalLinkIcon small />
    </span>
  )
}

function linkHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
