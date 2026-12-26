import { useContext, useEffect, useState } from 'react'
import { BackupContext } from '../../providers/backup'
import Button from '../../components/Button'
import ButtonsOnBottom from '../../components/ButtonsOnBottom'
import Content from '../../components/Content'
import Padded from '../../components/Padded'
import ErrorMessage from '../../components/Error'
import { ConfigContext } from '../../providers/config'
import { getOperatorInfo, operatorErrorText } from '../../lib/operator'
import { WalletContext } from '../../providers/wallet'
import Header from './Header'
import WarningBox from '../../components/Warning'
import InputUrl from '../../components/InputUrl'
import FlexCol from '../../components/FlexCol'
import Scanner from '../../components/Scanner'
import { OperatorContext, OperatorInfo } from '../../providers/operator'
import { SwapsContext } from '../../providers/swaps'
import { consoleError } from '../../lib/logs'
import { isNativeHost } from '../../lib/nativeBridge'
import LoadingLogo from '../../components/LoadingLogo'
import { isMainnet } from '../../lib/constants'
import { useTranslation } from '../../providers/language'
import { isValidUrl } from '@/lib/validators'

export default function Operator() {
  const { operatorInfo } = useContext(OperatorContext)
  const { backupConfig } = useContext(BackupContext)
  const { config, updateConfig } = useContext(ConfigContext)
  const { svcWallet, resetWallet, wallet } = useContext(WalletContext)
  const { pauseForBackup } = useContext(SwapsContext)
  const { t } = useTranslation()

  const [operatorUrl, setOperatorUrl] = useState('')
  const [error, setError] = useState('')
  const [info, setInfo] = useState<OperatorInfo>()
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

  useEffect(() => {
    if (!operatorUrl || !isValidOperatorUrl(operatorUrl)) return
    // don't do anything if same operator
    if (operatorUrl === config.operatorUrl) return setError(t('settings.sameOperator'))
    // test connection
    getOperatorInfo(operatorUrl).then((info) => {
      setError(info.unreachable ? t('settings.unableToConnect') : '')
      setInfo(info)
    })
  }, [operatorUrl, t])

  if (!svcWallet) return <LoadingLogo text={t('common.loading')} />

  // Mirrors the Advanced menu filter: block direct navigation to this screen too,
  // but still allow recovery if the current mainnet operator is unreachable.
  const blocked = isMainnet(operatorInfo.network) && !operatorInfo.unreachable

  const handleConnect = async () => {
    if (blocked) return
    setLoading(true)
    try {
      if (!info) return
      const resumePayments = await pauseForBackup()
      await resetWallet().catch((error) => {
        resumePayments()
        throw error
      })
      updateConfig({ ...config, operatorUrl: info.url })
      const backup = backupConfig({ ...config, operatorUrl: info.url })
      // The wallet is gone by now: without the reload, a native app would wait for it on the loading screen.
      await (isNativeHost() ? backup.catch(consoleError) : backup)
      location.reload() // reload app or else weird things happen
    } catch (err) {
      consoleError(err)
    } finally {
      setLoading(false)
    }
  }

  const handleEnter = () => {
    if (!info || Boolean(error)) return
    handleConnect()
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
            <InputUrl
              focus
              label={t('settings.operatorUrl')}
              onChange={setOperatorUrl}
              onEnter={handleEnter}
              openScan={() => setScan(true)}
              placeholder={config.operatorUrl}
            />
            <ErrorMessage error={Boolean(error)} text={error} />
            {info && !error ? <WarningBox green text={t('settings.operatorFound')} /> : null}
            <WarningBox text={t('settings.operatorResetWarning')} />
            {wallet.signer ? <WarningBox text={t('settings.unfinishedPayments')} /> : null}
          </FlexCol>
        </Padded>
      </Content>
      <ButtonsOnBottom>
        <Button
          onClick={handleConnect}
          label={t('settings.connectToOperator')}
          disabled={!info || Boolean(error)}
          loading={loading}
        />
      </ButtonsOnBottom>
    </>
  )
}
