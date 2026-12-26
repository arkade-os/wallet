import { useCallback, useContext, useRef, useState } from 'react'
import Button from '../../../components/Button'
import ButtonsOnBottom from '../../../components/ButtonsOnBottom'
import Content from '../../../components/Content'
import ErrorMessage from '../../../components/Error'
import FlexCol from '../../../components/FlexCol'
import FlexRow from '../../../components/FlexRow'
import Header from '../../../components/Header'
import LoadingLogo from '../../../components/LoadingLogo'
import Modal from '../../../components/Modal'
import Padded from '../../../components/Padded'
import Shadow from '../../../components/Shadow'
import Text from '../../../components/Text'
import AssetAvatar from '../../../components/AssetAvatar'
import { NavigationContext, Pages } from '../../../providers/navigation'
import { FlowContext } from '../../../providers/flow'
import { WalletContext } from '../../../providers/wallet'
import { consoleError } from '../../../lib/logs'
import { signerErrorText } from '../../../lib/signers/errorText'
import { signerErrorOf } from '../../../lib/signers/types'
import { useSignerPayment } from '../../../hooks/useSignerPayment'
import Input from '../../../components/Input'
import { prettyAssetAmount, unitsToAtomic } from '../../../lib/assets'
import { saveTransactionActivityMetadata } from '../../../lib/storage'
import { useTranslation } from '../../../providers/language'

export default function AppAssetReissue() {
  const { replace } = useContext(NavigationContext)
  const { assetInfo } = useContext(FlowContext)
  const { assetBalances, svcWallet, reloadWallet } = useContext(WalletContext)
  const { t } = useTranslation()
  const { run, checkAmount, hardware } = useSignerPayment()

  const [amount, setAmount] = useState(BigInt(0))
  const [amountText, setAmountText] = useState('')
  const [error, setError] = useState('')
  const [processing, setProcessing] = useState(false)
  const [opDone, setOpDone] = useState(false)
  const pendingNav = useRef<() => void>()
  const pendingConfirm = useRef(false)
  const [showConfirm, setShowConfirm] = useState(false)

  const name = assetInfo.metadata?.name ?? t('mint.unknown')
  const ticker = assetInfo.metadata?.ticker ?? ''
  const icon = assetInfo.metadata?.icon
  const decimals = assetInfo.metadata?.decimals ?? 0
  const balance = assetBalances.find((a) => a.assetId === assetInfo.assetId)?.amount ?? BigInt(0)

  const handleAmountChange = (value: string) => {
    if (hardware) setAmountText(value)
    const cents = unitsToAtomic(value, decimals)
    setAmount(cents)
  }

  const handleReissueRequest = () => {
    if (!assetInfo.assetId) {
      setError(t('mint.assetIdRequired'))
      return
    }
    if (!amount || amount <= 0) {
      setError(t('mint.amountMustBePositive'))
      return
    }
    setError('')
    setShowConfirm(true)
  }

  const processReissue = async () => {
    if (!svcWallet) return
    setShowConfirm(false)
    setProcessing(true)
    setError('')

    try {
      const title = t('mint.reissueTitle', { ticker: ticker || name })
      const txid = await run(title, () => svcWallet.assetManager.reissue({ assetId: assetInfo.assetId, amount }))
      if (!txid) throw new Error(t('send.errorSendingTransaction'))
      saveTransactionActivityMetadata(txid, { assetAction: 'reissued' })
      await reloadWallet()
      pendingNav.current = () => replace(Pages.AppAssetDetail, Pages.AppAssets)
      setOpDone(true)
    } catch (err) {
      if (!signerErrorOf(err)) consoleError(err, 'error reissuing asset')
      setError(signerErrorText(err))
      setProcessing(false)
    }
  }

  const handleReissueConfirm = () => {
    pendingConfirm.current = true
    setShowConfirm(false)
  }

  const handleConfirmExitComplete = () => {
    if (!pendingConfirm.current) return
    pendingConfirm.current = false
    void processReissue()
  }

  const handleExitComplete = useCallback(() => {
    pendingNav.current?.()
  }, [])

  if (processing || opDone)
    return (
      <LoadingLogo text={t('loading.reissuing')} done={opDone} exitMode='fly-up' onExitComplete={handleExitComplete} />
    )

  return (
    <>
      <Header text={t('mint.reissueTitle', { ticker: ticker || name })} back />
      <Modal open={showConfirm} onOpenChange={setShowConfirm} onExitComplete={handleConfirmExitComplete}>
        <FlexCol gap='1.5rem'>
          <FlexCol centered gap='0.5rem'>
            <Text big bold>
              {t('mint.confirmReissue')}
            </Text>
            <Text centered wrap color='neutral-500'>
              {t('mint.reissueWarning', { amount: prettyAssetAmount(amount, decimals), ticker: ticker || name })}
            </Text>
            {checkAmount ? <Text wrap>{checkAmount}</Text> : null}
          </FlexCol>
          <FlexRow>
            <Button onClick={() => setShowConfirm(false)} label={t('common.cancel')} secondary />
            <Button onClick={handleReissueConfirm} label={t('mint.reissue')} />
          </FlexRow>
        </FlexCol>
      </Modal>
      <Content>
        <Padded>
          <FlexCol gap='1rem'>
            <ErrorMessage error={Boolean(error)} text={error} />
            <Shadow border>
              <FlexRow between padding='0.75rem'>
                <div style={{ display: 'flex', alignItems: 'center', gap: '.5rem' }}>
                  <AssetAvatar icon={icon} ticker={ticker} size={32} />
                  <FlexCol gap='0'>
                    <Text bold>{name}</Text>
                    <Text color='neutral-500' smaller>
                      {ticker}
                    </Text>
                  </FlexCol>
                </div>
                <Text>
                  {prettyAssetAmount(balance, decimals)} {ticker}
                </Text>
              </FlexRow>
            </Shadow>
            <Input
              min='0'
              type='number'
              placeholder='1000'
              testId='asset-amount'
              value={hardware ? amountText : undefined}
              label={t('mint.additionalAmount')}
              onChange={handleAmountChange}
            />
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button label={t('mint.reissue')} onClick={handleReissueRequest} disabled={!amount} />
      </ButtonsOnBottom>
    </>
  )
}
