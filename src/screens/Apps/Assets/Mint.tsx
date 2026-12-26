import { useCallback, useContext, useEffect, useRef, useState } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../../components/ui/alert-dialog'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import ErrorMessage from '../../../components/Error'
import FlexCol from '../../../components/FlexCol'
import FlexRow from '../../../components/FlexRow'
import Header from '../../../components/Header'
import LoadingLogo from '../../../components/LoadingLogo'
import Padded from '../../../components/Padded'
import Shadow from '../../../components/Shadow'
import Text from '../../../components/Text'
import AssetAvatar from '../../../components/AssetAvatar'
import SegmentedControl from '../../../components/SegmentedControl'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { ConfigContext } from '../../../providers/config'
import { FlowContext } from '../../../providers/flow'
import { WalletContext } from '../../../providers/wallet'
import { consoleError } from '../../../lib/logs'
import { extractError } from '../../../lib/error'
import { signerErrorText } from '../../../lib/signers/errorText'
import { signerErrorOf } from '../../../lib/signers/types'
import { useSignerPayment } from '../../../hooks/useSignerPayment'
import { readConfigFromStorage, saveConfigToStorage, saveTransactionActivityMetadata } from '../../../lib/storage'
import {
  clearPendingAssetMint,
  ControlAssetTimeoutError,
  readPendingAssetMint,
  runNewAssetMint,
  withAssetMintLock,
  type PendingAssetMint,
} from '../../../lib/assetMintRecovery'
import type { AssetDetails, IssuanceParams, KnownMetadata } from '@arkade-os/sdk'
import Input from '../../../components/Input'
import AssetCard from '../../../components/AssetCard'
import { MAX_DECIMALS, prettyAssetAmount, unitsToAtomic } from '../../../lib/assets'
import { isInvalidDecimals, isInvalidMintAmount, isValidUrl } from '../../../lib/validators'
import InputAssetAmount from '@/components/InputAssetAmount'
import InputAssetDecimals from '@/components/InputAssetDecimals'
import { BackupContext } from '@/providers/backup'
import { useTranslation } from '../../../providers/language'

interface KnownAssetOption {
  assetId: string
  name: string
  ticker: string
  icon?: string
}

export default function AppAssetMint() {
  const { backupAndUpdateConfig } = useContext(BackupContext)
  const { replace } = useContext(NavigationContext)
  const { config } = useContext(ConfigContext)
  const { setAssetInfo } = useContext(FlowContext)
  const { svcWallet, assetBalances, assetMetadataCache, setCacheEntry, iconApprovalManager } = useContext(WalletContext)
  const { t } = useTranslation()
  const { run, checkAmount, hardware } = useSignerPayment()

  const [amountTextValue, setAmountTextValue] = useState('')
  const [amount, setAmount] = useState(BigInt(0))
  const [name, setName] = useState('')
  const [ticker, setTicker] = useState('')
  const [decimalsText, setDecimalsText] = useState<string>('0')
  const [decimals, setDecimals] = useState<number>(0)
  const [iconUrl, setIconUrl] = useState('')
  const [error, setError] = useState('')
  const [minting, setMinting] = useState(false)
  const [signerError, setSignerError] = useState('')

  const [controlAssetId, setControlAssetId] = useState('')
  const [showControlDropdown, setShowControlDropdown] = useState(false)
  const [knownAssets, setKnownAssets] = useState<KnownAssetOption[]>([])
  const [controlMode, setControlMode] = useState<'None' | 'Existing' | 'New'>('None')
  const [ctrlAmount, setCtrlAmount] = useState(1)
  const [mintingText, setMintingText] = useState(() => t('loading.mintingAsset'))
  const [mintDone, setMintDone] = useState(false)
  const [confirmDiscard, setConfirmDiscard] = useState(false)
  const pendingNav = useRef<() => void>()
  const [recovery, setRecovery] = useState<{ pending: PendingAssetMint | null; error: string }>(() => {
    try {
      return { pending: readPendingAssetMint(), error: '' }
    } catch (err) {
      return { pending: null, error: extractError(err) }
    }
  })

  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key !== 'pendingAssetMint' && event.key !== null) return
      try {
        setRecovery({ pending: readPendingAssetMint(), error: '' })
      } catch (err) {
        setRecovery({ pending: null, error: extractError(err) })
      }
    }
    window.addEventListener('storage', refresh)
    return () => window.removeEventListener('storage', refresh)
  }, [])

  useEffect(() => {
    const load = async () => {
      if (!svcWallet) return
      const options: KnownAssetOption[] = []
      for (const ab of assetBalances) {
        let meta = assetMetadataCache.get(ab.assetId) as AssetDetails | undefined
        if (!meta) {
          try {
            const fetched = await svcWallet.assetManager.getAssetDetails(ab.assetId)
            if (fetched) meta = setCacheEntry(ab.assetId, fetched)
          } catch {
            // skip assets we can't fetch metadata for
          }
        }
        options.push({
          assetId: ab.assetId,
          name: meta?.metadata?.name ?? `${ab.assetId.slice(0, 8)}...`,
          ticker: meta?.metadata?.ticker ?? '',
          icon: meta?.metadata?.icon,
        })
      }
      setKnownAssets(options)
    }
    load()
  }, [svcWallet, assetBalances, assetMetadataCache])

  useEffect(() => {
    if (recovery.pending || recovery.error) return
    // validate amount
    const invalidAmountReason = isInvalidMintAmount(amountTextValue)
    if (invalidAmountReason) return setError(invalidAmountReason)
    // validate decimals
    const invalidDecimalsReason = isInvalidDecimals(decimalsText)
    if (invalidDecimalsReason) return setError(invalidDecimalsReason)
    // convert amount to cents and validate
    const cents = unitsToAtomic(amountTextValue, Number(decimalsText))
    const invalidCentsReason = isInvalidMintAmount(cents)
    if (invalidCentsReason) return setError(invalidCentsReason)
    // validate icon URL: must start with http(s)://
    if (iconUrl && !isValidUrl(iconUrl)) return setError(t('mint.invalidIconUrl'))
    // all validations passed
    setError('')
    setAmount(cents)
    setDecimals(Number(decimalsText))
  }, [amountTextValue, decimalsText, iconUrl, recovery.pending, recovery.error, t])

  const handleMint = async () => {
    if (!svcWallet || minting) return

    if (!recovery.pending && controlMode !== 'New') {
      try {
        const pending = readPendingAssetMint()
        if (pending) {
          setRecovery({ pending, error: '' })
          return
        }
      } catch (err) {
        setRecovery({ pending: null, error: extractError(err) })
        return
      }
    }

    if (!recovery.pending && (!amount || amount <= 0)) {
      return setError(t('mint.amountMustBePositive'))
    }

    if (
      !recovery.pending &&
      (decimals === undefined || !Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS)
    ) {
      return setError(t('mint.invalidDecimals', { max: MAX_DECIMALS }))
    }

    if (!recovery.pending && iconUrl && !isValidUrl(iconUrl)) return setError(t('mint.invalidIconUrl'))

    const supply = amount

    setMinting(true)
    setError('')
    setSignerError('')

    const issue = async () => {
      const metadata: KnownMetadata = {}
      if (name) metadata.name = name
      if (ticker) metadata.ticker = ticker
      metadata.decimals = decimals
      if (iconUrl) metadata.icon = iconUrl

      let resolvedControlAssetId = controlMode === 'Existing' ? controlAssetId : ''

      if (controlMode === 'New' || recovery.pending) {
        setMintingText(t('loading.mintingControlAsset'))
        const ctrlMeta: KnownMetadata = { decimals: 0 }
        if (name) ctrlMeta.name = `ctrl-${name}`
        if (ticker) ctrlMeta.ticker = `ctrl-${ticker}`
        const importAssets = (...ids: string[]) => {
          const current = readConfigFromStorage() ?? config
          const importedAssets = Array.from(new Set([...current.importedAssets, ...ids]))
          const updated = { ...current, importedAssets }
          saveConfigToStorage(updated)
          backupAndUpdateConfig(updated)
        }
        await runNewAssetMint(
          svcWallet,
          config.operatorUrl,
          recovery.pending
            ? null
            : { amount: supply, metadata, controlAmount: BigInt(ctrlAmount), controlMetadata: ctrlMeta },
          (pending) => setRecovery({ pending, error: '' }),
          (pending) => {
            if (!pending.control) throw new Error('Missing control asset in pending mint.')
            importAssets(pending.control.assetId)
            saveTransactionActivityMetadata(pending.control.arkTxId, { assetAction: 'issued' })
            iconApprovalManager.approve(pending.control.assetId)
            setCacheEntry(pending.control.assetId, {
              assetId: pending.control.assetId,
              supply: BigInt(pending.controlAmount),
              metadata: pending.controlMetadata,
            })
            setMintingText(t('loading.mintingAsset'))
          },
          (pending) => {
            if (!pending.control || !pending.asset) throw new Error('Missing asset in pending mint.')
            importAssets(pending.control.assetId, pending.asset.assetId)
            saveTransactionActivityMetadata(pending.asset.arkTxId, { assetAction: 'issued' })
            iconApprovalManager.approve(pending.asset.assetId)
            const details = {
              assetId: pending.asset.assetId,
              supply: BigInt(pending.amount),
              metadata: pending.metadata,
              controlAssetId: pending.control.assetId,
            }
            setCacheEntry(pending.asset.assetId, details)
            setAssetInfo(details)
          },
        )
        setRecovery({ pending: null, error: '' })
        pendingNav.current = () => replace(Pages.AppAssetMintSuccess, Pages.AppAssets)
        setMintDone(true)
        return
      }

      setMintingText(t('loading.mintingAsset'))
      const params: IssuanceParams = { amount: supply, metadata }
      if (resolvedControlAssetId) params.controlAssetId = resolvedControlAssetId

      const result = await svcWallet.assetManager.issue(params)
      if (!result.arkTxId || !result.assetId) throw new Error(t('send.errorSendingTransaction'))
      saveTransactionActivityMetadata(result.arkTxId, { assetAction: 'issued' })
      const newAssetId = result.assetId
      iconApprovalManager.approve(newAssetId)

      const importedAssets = [...config.importedAssets]
      if (resolvedControlAssetId && !importedAssets.includes(resolvedControlAssetId)) {
        importedAssets.push(resolvedControlAssetId)
      }
      if (!importedAssets.includes(newAssetId)) {
        importedAssets.push(newAssetId)
      }
      backupAndUpdateConfig({ ...config, importedAssets })

      const assetDetails = {
        assetId: newAssetId,
        supply,
        metadata,
        controlAssetId: resolvedControlAssetId || undefined,
      }
      setCacheEntry(newAssetId, assetDetails)
      setAssetInfo(assetDetails)
      pendingNav.current = () => replace(Pages.AppAssetMintSuccess, Pages.AppAssets)
      setMintDone(true)
    }
    try {
      const title = recovery.pending
        ? t('mint.resumeMint')
        : controlMode === 'New'
          ? t('signer.mintBoth')
          : t('mint.mint')
      await run(title, issue)
    } catch (err) {
      if (signerErrorOf(err)) setSignerError(signerErrorText(err))
      else {
        consoleError(err, 'error minting asset')
        setError(err instanceof ControlAssetTimeoutError ? t('mint.controlWaitTimeout') : extractError(err))
      }
      setMinting(false)
    }
  }

  const selectedControl = knownAssets.find((a) => a.assetId === controlAssetId) ?? null

  const disabledReason = !name
    ? t('mint.enterName')
    : name.length > 40
      ? t('mint.nameTooLong')
      : !ticker
        ? t('mint.enterTicker')
        : ticker.length > 8
          ? t('mint.tickerTooLong')
          : !amount
            ? t('mint.enterAmount')
            : amount <= 0
              ? t('mint.amountMustBePositive')
              : decimals === undefined || isNaN(decimals) || decimals < 0 || decimals > MAX_DECIMALS
                ? t('mint.decimalsRange', { max: MAX_DECIMALS })
                : controlMode === 'New' && !ctrlAmount
                  ? t('mint.enterControlAmount')
                  : controlMode === 'New' && (isNaN(ctrlAmount) || ctrlAmount <= 0)
                    ? t('mint.controlAmountPositive')
                    : !isValidUrl(iconUrl)
                      ? t('mint.invalidIconUrl')
                      : ''

  const handleExitComplete = useCallback(() => {
    pendingNav.current?.()
  }, [])

  if (minting || mintDone)
    return <LoadingLogo text={mintingText} done={mintDone} exitMode='fly-up' onExitComplete={handleExitComplete} />

  if (recovery.pending || recovery.error) {
    const pending = recovery.pending
    const uncertain = pending?.stage === 'issuing-control' || pending?.stage === 'issuing-asset'
    return (
      <>
        <Header text={t('mint.title')} back />
        <Content>
          <Padded>
            <FlexCol gap='1rem'>
              <ErrorMessage
                error={Boolean(error || recovery.error || signerError)}
                text={error || recovery.error || signerError}
              />
              <Text>{t(uncertain || recovery.error ? 'mint.recoveryUnknown' : 'mint.recoveryPending')}</Text>
              {pending?.metadata.name ? <Text>{pending.metadata.name}</Text> : null}
              {hardware && pending && !uncertain ? (
                <Text wrap>
                  {prettyAssetAmount(BigInt(pending.amount), pending.metadata.decimals ?? 0)} {pending.metadata.ticker}
                </Text>
              ) : null}
              {checkAmount && pending && !uncertain ? <Text wrap>{checkAmount}</Text> : null}
              {pending?.control ? <Text copy={pending.control.assetId}>{pending.control.assetId}</Text> : null}
            </FlexCol>
          </Padded>
        </Content>
        {pending ? (
          <ButtonsOnBottom>
            {!uncertain ? <Button label={t('mint.resumeMint')} onClick={handleMint} /> : null}
            <Button secondary label={t('mint.discardMint')} onClick={() => setConfirmDiscard(true)} />
            <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{t('mint.discardMint')}</AlertDialogTitle>
                  <AlertDialogDescription>{t('mint.discardMintWarning')}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel className='min-h-11'>{t('common.cancel')}</AlertDialogCancel>
                  <AlertDialogAction
                    className='min-h-11'
                    variant='destructive'
                    onClick={async () => {
                      setConfirmDiscard(false)
                      try {
                        await withAssetMintLock(async () => clearPendingAssetMint())
                        setRecovery({ pending: null, error: '' })
                        setError('')
                        setSignerError('')
                      } catch (err) {
                        setError(extractError(err))
                      }
                    }}
                  >
                    {t('mint.discardMint')}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </ButtonsOnBottom>
        ) : null}
      </>
    )
  }

  return (
    <>
      <Header text={t('mint.title')} back />
      <Content>
        <Padded>
          <FlexCol gap='1rem'>
            <ErrorMessage error={Boolean(error || signerError)} text={error || signerError} />
            {checkAmount ? <Text wrap>{checkAmount}</Text> : null}
            <AssetCard
              assetId='preview'
              balance={amount}
              name={name}
              ticker={ticker}
              icon={iconUrl && isValidUrl(iconUrl) ? iconUrl : undefined}
              decimals={decimals}
            />
            <FlexRow gap='0.5rem' alignItems='flex-end'>
              <div style={{ flex: 1 }}>
                <Input
                  label={t('mint.name')}
                  maxLength={40}
                  testId='asset-name'
                  value={hardware ? name : undefined}
                  placeholder={t('mint.myToken')}
                  onChange={(v: string) => setName(v.slice(0, 40))}
                />
              </div>
              <div style={{ width: '6rem' }}>
                <Input
                  maxLength={8}
                  label={t('mint.ticker')}
                  placeholder='TKN'
                  testId='asset-ticker'
                  value={hardware ? ticker : undefined}
                  onChange={(v: string) => setTicker(v.slice(0, 8))}
                />
              </div>
            </FlexRow>

            <FlexRow gap='0.5rem' alignItems='flex-end'>
              <div style={{ flex: 1 }}>
                <InputAssetAmount
                  label={t('mint.amount')}
                  placeholder='1000'
                  testId='asset-amount'
                  value={hardware ? amountTextValue : undefined}
                  onChange={setAmountTextValue}
                />
              </div>
              <div style={{ width: '6rem' }}>
                <InputAssetDecimals
                  placeholder='0'
                  label={t('mint.decimals')}
                  testId='asset-decimals'
                  value={hardware ? decimalsText : undefined}
                  onChange={setDecimalsText}
                />
              </div>
            </FlexRow>

            <Input
              type='url'
              label={t('mint.iconUrl')}
              value={iconUrl}
              testId='asset-icon-url'
              placeholder='https://...'
              onChange={setIconUrl}
            />

            <FlexCol gap='0.5rem'>
              <Text smaller color='neutral-500'>
                {t('mint.controlAsset')}
              </Text>
              <SegmentedControl
                options={['None', 'Existing', 'New']}
                getLabel={(v) =>
                  v === 'None' ? t('mint.none') : v === 'Existing' ? t('mint.existing') : t('mint.new')
                }
                selected={controlMode}
                onChange={(v) => {
                  setControlMode(v as 'None' | 'Existing' | 'New')
                  if (v === 'None') setControlAssetId('')
                }}
              />

              {controlMode === 'Existing' ? (
                <FlexCol gap='0.25rem'>
                  {knownAssets.length > 0 ? (
                    <>
                      <Shadow border onClick={() => setShowControlDropdown(!showControlDropdown)}>
                        <FlexRow between padding='0.625rem 0.5rem'>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem', minWidth: 0, flex: 1 }}>
                            {selectedControl ? (
                              <>
                                <AssetAvatar icon={selectedControl.icon} ticker={selectedControl.ticker} size={24} />
                                <Text>
                                  {selectedControl.name} {selectedControl.ticker ? `(${selectedControl.ticker})` : ''}
                                </Text>
                              </>
                            ) : (
                              <Text color='neutral-500'>{t('mint.selectFromWallet')}</Text>
                            )}
                          </div>
                          <Text color='neutral-500' smaller>
                            {showControlDropdown ? '▲' : '▼'}
                          </Text>
                        </FlexRow>
                      </Shadow>
                      {showControlDropdown ? (
                        <div style={{ maxHeight: '30vh', overflowY: 'auto', width: '100%' }}>
                          <FlexCol gap='0.25rem'>
                            {controlAssetId ? (
                              <Shadow
                                onClick={() => {
                                  setControlAssetId('')
                                  setShowControlDropdown(false)
                                }}
                              >
                                <FlexRow padding='0.625rem 0.5rem'>
                                  <Text color='neutral-500'>{t('mint.none')}</Text>
                                </FlexRow>
                              </Shadow>
                            ) : null}
                            {knownAssets.map((asset) => (
                              <Shadow
                                key={asset.assetId}
                                onClick={() => {
                                  setControlAssetId(asset.assetId)
                                  setShowControlDropdown(false)
                                }}
                              >
                                <FlexRow padding='0.625rem 0.5rem'>
                                  <AssetAvatar icon={asset.icon} ticker={asset.ticker} size={24} />
                                  <Text>
                                    {asset.name} {asset.ticker ? `(${asset.ticker})` : ''}
                                  </Text>
                                </FlexRow>
                              </Shadow>
                            ))}
                          </FlexCol>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  <Input
                    value={controlAssetId}
                    onChange={setControlAssetId}
                    placeholder={t('mint.pasteAssetId')}
                    testId='control-asset-id'
                  />
                </FlexCol>
              ) : null}

              {controlMode === 'New' ? (
                <FlexCol gap='0.5rem'>
                  <Text smaller color='neutral-500'>
                    {name ? `ctrl-${name}` : 'ctrl-...'} {ticker ? `(ctrl-${ticker})` : ''}
                  </Text>
                  <Input
                    min='0'
                    step='1'
                    type='number'
                    label={t('mint.controlAmount')}
                    testId='control-asset-amount'
                    value={hardware ? ctrlAmount || '' : undefined}
                    onChange={(v: string) => setCtrlAmount(Number(v))}
                  />
                </FlexCol>
              ) : null}
            </FlexCol>
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {disabledReason ? (
          <Text centered smaller color='neutral-500'>
            {disabledReason}
          </Text>
        ) : null}
        <Button label={t('mint.mint')} onClick={handleMint} disabled={Boolean(disabledReason)} />
      </ButtonsOnBottom>
    </>
  )
}
