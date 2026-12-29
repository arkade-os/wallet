import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { taxiPaymentKey } from '@arkade-taxi/client/wallet'
import { hex } from '@scure/base'
import { BackupContext } from '../../providers/backup'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import ErrorMessage from '../../components/Error'
import Text from '../../components/Text'
import { toast } from '../../components/Toast'
import { ConfigContext } from '../../providers/config'
import { getOperatorInfo, operatorErrorText } from '../../lib/operator'
import { withTaxiPaymentLock } from '../../lib/directTaxiSend'
import { taxiWallet } from '../../lib/taxi'
import { unverifiedRefundCopy } from '../../lib/taxiActivity'
import { readWalletFromStorage } from '../../lib/storage'
import { ReceiverClaimsContext } from '../../providers/receiverClaims'
import RefundArchive from './RefundArchive'
import { WalletContext } from '../../providers/wallet'
import Header from './Header'
import WarningBox from '../../components/Warning'
import InputUrl from '../../components/InputUrl'
import FlexCol from '../../components/FlexCol'
import Scanner from '../../components/Scanner'
import { OperatorContext, OperatorInfo } from '../../providers/operator'
import { consoleError } from '../../lib/logs'
import LoadingLogo from '../../components/LoadingLogo'
import { isMainnet } from '../../lib/constants'
import { useTranslation } from '../../providers/language'
import { isValidUrl } from '@/lib/validators'

type Archive = { copy: string; scope: string }

export default function Operator() {
  const { operatorInfo } = useContext(OperatorContext)
  const { backupConfig } = useContext(BackupContext)
  const { config, updateConfig } = useContext(ConfigContext)
  const { svcWallet, resetWallet, wallet } = useContext(WalletContext)
  const { claimsClear } = useContext(ReceiverClaimsContext)
  const { t } = useTranslation()

  const [operatorUrl, setOperatorUrl] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState<OperatorInfo>()
  const [switchError, setSwitchError] = useState('')
  const [archive, setArchive] = useState<Archive>()
  const switching = useRef<OperatorInfo>()
  const [scan, setScan] = useState(false)
  const [loading, setLoading] = useState(false)

  const isValidOperatorUrl = (url: string) => {
    let fullUrl = url
    if (url.startsWith('localhost') || url.startsWith('127.0.0.1')) fullUrl = 'http://' + url
    else if (!url.startsWith('http')) fullUrl = 'https://' + url
    return isValidUrl(fullUrl)
  }

  useEffect(() => {
    setError(
      operatorInfo.unreachable
        ? operatorErrorText(operatorInfo, t('init.operatorUnreachable'), t('errors.outdatedWallet'))
        : '',
    )
  }, [operatorInfo.unreachable, operatorInfo.outdated, t])

  const network = wallet?.network || operatorInfo.network
  const blocked = (isMainnet(operatorInfo.network) || isMainnet(network)) && !operatorInfo.unreachable

  useLayoutEffect(() => {
    setSwitchError('')
    setArchive(undefined)
    return () => {
      switching.current = undefined
    }
  }, [operatorUrl, config.operatorUrl, network, blocked, scan, svcWallet, t, wallet?.pubkey, claimsClear])

  useEffect(() => {
    setInfo(undefined)
    if (scan || !operatorUrl || !isValidOperatorUrl(operatorUrl)) return
    if (operatorUrl === config.operatorUrl) return setError(t('settings.sameOperator'))
    let cancelled = false
    getOperatorInfo(operatorUrl).then((info) => {
      if (cancelled) return
      setError(info.unreachable ? t('settings.unableToConnect') : '')
      setInfo(info)
    })
    return () => {
      cancelled = true
    }
  }, [operatorUrl, config.operatorUrl, network, blocked, scan, svcWallet, t, wallet?.pubkey])

  if (!svcWallet) return <LoadingLogo text={t('common.loading')} />

  const handleConnect = async (approved?: Archive) => {
    if (blocked || !info || info.url !== operatorUrl || info.unreachable || error || loading || switching.current)
      return
    if (archive !== approved) return
    switching.current = info
    setArchive(undefined)
    setLoading(true)
    setSwitchError('')
    let failureMessage = ''
    let paymentWarning = ''
    let resetComplete = false
    const switchOperator = async (senderKey: string) => {
      if (switching.current !== info) return
      const owner = readWalletFromStorage()
      const scope =
        owner?.pubkey && owner.pubkey === wallet.pubkey
          ? JSON.stringify([senderKey, owner.pubkey, owner.instanceId, network, config.operatorUrl, info.url])
          : undefined
      if (!scope || (approved && approved.scope !== scope)) return setSwitchError(t('settings.operatorWalletChanged'))
      const checkPayments = () => {
        if (switching.current !== info) throw new Error('Operator switch cancelled')
        paymentWarning = t('settings.operatorPaymentCheckFailed')
        const direct = localStorage.getItem(taxiPaymentKey(network, senderKey))
        if (direct !== null || taxiWallet.journal.readAssetPayment(senderKey, network)) {
          paymentWarning = t('settings.operatorPaymentPending')
        } else {
          const records = taxiWallet.activity.unresolved(network)
          const copy = records.length && claimsClear() ? unverifiedRefundCopy(records) : undefined
          const matches = approved && approved.copy === copy
          if (copy && !approved) setArchive({ copy, scope })
          paymentWarning = (records.length || approved) && !matches ? t('settings.operatorActivityPending') : ''
        }
        if (paymentWarning) throw new Error(paymentWarning)
      }
      checkPayments()
      failureMessage = t('settings.resetFailed')
      await resetWallet(checkPayments)
      resetComplete = true
      const next = { ...config, operatorUrl: info.url }
      failureMessage = t('settings.operatorSaveFailed')
      await updateConfig(next)
      failureMessage = t('settings.operatorBackupFailed')
      await backupConfig(next)
      location.reload()
    }
    try {
      if (!network) return setSwitchError(t('settings.operatorPaymentCheckFailed'))
      if (!readWalletFromStorage()?.pubkey) return setSwitchError(t('settings.operatorWalletChanged'))
      // Without Web Locks the SDK cannot start a send. Existing records still need checking.
      if (navigator.locks) await withTaxiPaymentLock(svcWallet, network, switchOperator)
      else await switchOperator(hex.encode(await svcWallet.identity.xOnlyPublicKey()))
    } catch (err) {
      if (paymentWarning) return setSwitchError(paymentWarning)
      if (failureMessage) consoleError(err)
      else if (switching.current !== info) return
      if (resetComplete) {
        toast.error(failureMessage, {
          id: 'operator-switch',
          duration: Infinity,
          dismissible: false,
          action: { label: t('components.reload'), onClick: () => location.reload() },
        })
      } else setSwitchError(failureMessage || t('settings.operatorPaymentCheckFailed'))
    } finally {
      switching.current = undefined
      setLoading(false)
    }
  }

  if (scan)
    return (
      <Scanner
        close={() => setScan(false)}
        label={t('settings.operatorUrl')}
        onData={(data) => {
          setOperatorUrl(data)
          setScan(false)
        }}
        onError={setError}
      />
    )

  if (blocked) {
    return (
      <>
        <Header text={t('settings.operator')} back />
        <Content>
          <Padded>
            <WarningBox text={t('settings.operatorUnavailableOnMainnet')} />
          </Padded>
        </Content>
      </>
    )
  }

  return (
    <>
      <Header text={t('settings.operator')} back />
      <Content>
        <Padded>
          <FlexCol>
            {archive ? (
              <>
                <div>
                  <Text small>{t('settings.operatorUrl')}</Text>
                  <Text medium wrap>
                    {operatorUrl}
                  </Text>
                </div>
                <Text wrap>{t('settings.refundArchiveWarning')}</Text>
              </>
            ) : (
              <>
                <InputUrl
                  focus={!loading}
                  label={t('settings.operatorUrl')}
                  onChange={setOperatorUrl}
                  onEnter={() => void handleConnect()}
                  openScan={() => setScan(true)}
                  placeholder={config.operatorUrl}
                  value={operatorUrl}
                />
                <ErrorMessage error={Boolean(error || switchError)} text={switchError || error} />
              </>
            )}
            {info && !error && !switchError ? <WarningBox green text={t('settings.operatorFound')} /> : null}
            <WarningBox text={t('settings.operatorResetWarning')} />
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        {archive ? (
          <RefundArchive
            copy={archive.copy}
            onCancel={() => {
              setArchive(undefined)
              setSwitchError('')
            }}
            onConfirm={() => void handleConnect(archive)}
          />
        ) : (
          <Button
            onClick={() => void handleConnect()}
            label={t('settings.connectToOperator')}
            disabled={!info || Boolean(error) || loading}
            loading={loading}
          />
        )}
      </ButtonsOnBottom>
    </>
  )
}
